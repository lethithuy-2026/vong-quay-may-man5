/**
 * LUCKY CLASS V2 - BẢO VỆ DỮ LIỆU, ĐỒNG BỘ AN TOÀN & HÀNG ĐỢI NGOẠI TUYẾN
 * ------------------------------------------------------------------------
 * - Giữ nguyên tên IndexedDB "LuckyClassDB", store "stateStore", key "main".
 * - Sao lưu tự động trước nâng cấp tại key "backup_pre_upgrade_v1".
 * - Đọc cấu hình Supabase dùng chung từ window.LUCKY_CLASS_CONFIG (config.js).
 * - Chặn ngay khóa service_role (tuyệt đối không để khóa admin trên client).
 * - Phân trang toàn bộ bảng (1000 dòng/trang), kiểm tra lỗi TỪNG bảng.
 * - Đồng bộ theo từng bản ghi có updated_at & xóa mềm (deleted_at + tombstones).
 * - Hợp nhất theo ID khi lần đầu kết nối Cloud, hỏi giáo viên khi xung đột.
 * - Hàng đợi nộp bài ngoại tuyến tự gửi lại không trùng lặp.
 */
(function (global) {
  'use strict';

  const BACKUP_KEY = 'backup_pre_upgrade_v1';
  const AUTO_BACKUP_KEY = 'backup_auto_latest_v2';
  const SYNC_META_KEY = 'sync_meta_v2';
  const OFFLINE_QUEUE_KEY = 'student_offline_queue_v1';
  const LOCAL_PIN_LOCK_KEY = 'lc_local_pin_lock_v1';
  const PAGE_SIZE = 1000;

  const CORE_COLLECTIONS = [
    'schools', 'grades', 'classes', 'students',
    'questions', 'gameSessions', 'scoreHistory', 'classPosts'
  ];
  const NEW_COLLECTIONS = ['assignments', 'assignmentClasses', 'assignmentAttempts'];
  const ALL_COLLECTIONS = [...CORE_COLLECTIONS, ...NEW_COLLECTIONS];

  const TABLE_MAP = {
    schools: 'schools',
    grades: 'grades',
    classes: 'classes',
    students: 'students',
    questions: 'questions',
    gameSessions: 'game_sessions',
    scoreHistory: 'score_history',
    classPosts: 'class_posts',
    assignments: 'assignments',
    assignmentClasses: 'assignment_classes',
    assignmentAttempts: 'assignment_attempts'
  };

  // Trạng thái theo dõi đồng bộ trong bộ nhớ
  const SYNC_STATE = {
    isSyncing: false,
    lastSyncAt: '',
    lastError: '',
    preUpgradeCounts: null,
    backupCreatedAt: '',
    autoBackupAt: '',
    autoBackupCounts: null,
    autoBackupAvailableForEmptyRecovery: false,
    initialCloudMergeDone: false,
    dirtyIds: {},       // collection -> Set(id)
    lastSyncedSnap: {}, // collection -> Map(id -> signature string)
    pendingQueueCount: 0,
    isFlushingQueue: false,
    syncMeta: { cloudConnectedUrl: '', firstMergeDone: false, tombstones: {} }
  };

  // ---------- Tiện ích kiểm tra JWT service_role ----------
  function detectSupabaseKeyRole(key) {
    if (!key || typeof key !== 'string') return '';
    const trimmed = key.trim();
    if (trimmed.startsWith('sb_secret_')) return 'service_role';
    const parts = trimmed.split('.');
    if (parts.length !== 3) return '';
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const json = JSON.parse(atob(padded));
      return json.role || '';
    } catch (e) {
      return '';
    }
  }

  function isServiceRoleKey(key) {
    const role = detectSupabaseKeyRole(key);
    return role === 'service_role' || role === 'supabase_admin';
  }

  function getEffectiveSupabaseConfig() {
    const fileCfg = global.LUCKY_CLASS_CONFIG || {};
    const fileUrl = String(fileCfg.supabaseUrl || '').trim();
    const fileKey = String(fileCfg.supabaseAnonKey || '').trim();
    const localUrl = (typeof DB !== 'undefined' && DB.settings) ? String(DB.settings.supabaseUrl || '').trim() : '';
    const localKey = (typeof DB !== 'undefined' && DB.settings) ? String(DB.settings.supabaseAnonKey || '').trim() : '';

    let source = 'none';
    let url = '';
    let key = '';
    if (fileUrl && fileKey) {
      source = 'config.js';
      url = fileUrl;
      key = fileKey;
    } else if (localUrl && localKey) {
      source = 'local';
      url = localUrl;
      key = localKey;
    }

    const blockedServiceRole = Boolean(key && isServiceRoleKey(key));
    return {
      url: blockedServiceRole ? '' : url,
      anonKey: blockedServiceRole ? '' : key,
      source,
      blockedServiceRole,
      configured: Boolean(url && key && !blockedServiceRole && global.supabase)
    };
  }

  // ---------- IndexedDB helper dùng chung LuckyClassDB / stateStore ----------
  async function idbGetKey(key) {
    const idb = await openIDB();
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbPutKey(key, payload) {
    const idb = await openIDB();
    return new Promise((resolve, reject) => {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({ id: key, payload, updatedAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // ---------- Đếm số lượng bản ghi để đối chiếu bảo toàn dữ liệu ----------
  function countDBRecords(dbObj) {
    const d = dbObj || (typeof DB !== 'undefined' ? DB : {});
    return {
      schools: Array.isArray(d.schools) ? d.schools.length : 0,
      grades: Array.isArray(d.grades) ? d.grades.length : 0,
      classes: Array.isArray(d.classes) ? d.classes.length : 0,
      students: Array.isArray(d.students) ? d.students.length : 0,
      questions: Array.isArray(d.questions) ? d.questions.length : 0,
      gameSessions: Array.isArray(d.gameSessions) ? d.gameSessions.length : 0,
      scoreHistory: Array.isArray(d.scoreHistory) ? d.scoreHistory.length : 0,
      classPosts: Array.isArray(d.classPosts) ? d.classPosts.length : 0,
      assignments: Array.isArray(d.assignments) ? d.assignments.length : 0,
      assignmentClasses: Array.isArray(d.assignmentClasses) ? d.assignmentClasses.length : 0,
      assignmentAttempts: Array.isArray(d.assignmentAttempts) ? d.assignmentAttempts.length : 0
    };
  }

  function hasAnyCoreData(dbObj) {
    const c = countDBRecords(dbObj);
    return (c.schools + c.grades + c.classes + c.students + c.questions + c.gameSessions + c.scoreHistory + c.classPosts) > 0;
  }

  // ---------- Chuẩn hóa mảng mới & đảm bảo updatedAt cho dữ liệu cũ ----------
  function ensureV2SchemaOnDB() {
    if (typeof DB === 'undefined') return;
    const nowIso = new Date().toISOString();
    for (const col of ALL_COLLECTIONS) {
      if (!Array.isArray(DB[col])) DB[col] = [];
      for (const item of DB[col]) {
        if (item && typeof item === 'object' && !item.updatedAt) {
          item.updatedAt = item.createdAt || nowIso;
        }
      }
    }
    if (!DB._tombstones || typeof DB._tombstones !== 'object') {
      DB._tombstones = {};
    }
    if (DB.settings) {
      if (typeof DB.settings.mustChangePin !== 'boolean') DB.settings.mustChangePin = false;
    }
  }

  // ---------- Tự động sao lưu trước khi nâng cấp ----------
  async function ensurePreUpgradeBackup(rawPayload) {
    try {
      const existingBackup = await idbGetKey(BACKUP_KEY);
      if (existingBackup && existingBackup.payload) {
        SYNC_STATE.backupCreatedAt = existingBackup.payload.createdAt || '';
        SYNC_STATE.preUpgradeCounts = existingBackup.payload.counts || null;
        return;
      }
      const source = rawPayload || (typeof DB !== 'undefined' ? DB : null);
      if (!source || !hasAnyCoreData(source)) return;
      const snapshot = {
        createdAt: new Date().toISOString(),
        schemaVersion: 1,
        counts: countDBRecords(source),
        data: JSON.parse(JSON.stringify(source))
      };
      await idbPutKey(BACKUP_KEY, snapshot);
      SYNC_STATE.backupCreatedAt = snapshot.createdAt;
      SYNC_STATE.preUpgradeCounts = snapshot.counts;
      try {
        // Bản dự phòng nhẹ chỉ lưu metadata thống kê trong localStorage
        localStorage.setItem('lucky_class_pre_upgrade_counts_v2', JSON.stringify({
          createdAt: snapshot.createdAt,
          counts: snapshot.counts
        }));
      } catch (e) {}
    } catch (err) {
      console.warn('[LuckySyncV2] Không tạo được backup tự động:', err);
    }
  }

  // ---------- Bản sao lưu cuộn tự động (KHÔNG bao giờ ghi đè bằng dữ liệu rỗng) ----------
  async function saveAutoRollingBackup(dbObj) {
    try {
      const target = dbObj || (typeof DB !== 'undefined' ? DB : null);
      if (!target || !hasAnyCoreData(target)) return false;
      const counts = countDBRecords(target);
      const snapshot = {
        createdAt: new Date().toISOString(),
        schemaVersion: 2,
        counts,
        data: JSON.parse(JSON.stringify(target))
      };
      await idbPutKey(AUTO_BACKUP_KEY, snapshot);
      SYNC_STATE.autoBackupAt = snapshot.createdAt;
      SYNC_STATE.autoBackupCounts = counts;
      SYNC_STATE.autoBackupAvailableForEmptyRecovery = false;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function inspectAutoRollingBackup() {
    try {
      const rec = await idbGetKey(AUTO_BACKUP_KEY);
      if (rec && rec.payload && rec.payload.data && hasAnyCoreData(rec.payload.data)) {
        SYNC_STATE.autoBackupAt = rec.payload.createdAt || '';
        SYNC_STATE.autoBackupCounts = rec.payload.counts || countDBRecords(rec.payload.data);
        SYNC_STATE.autoBackupAvailableForEmptyRecovery = !hasAnyCoreData(DB);
        return rec.payload;
      }
      // Fallback sang bản backup_pre_upgrade_v1 nếu có
      const pre = await idbGetKey(BACKUP_KEY);
      if (pre && pre.payload && pre.payload.data && hasAnyCoreData(pre.payload.data)) {
        SYNC_STATE.autoBackupAvailableForEmptyRecovery = !hasAnyCoreData(DB);
        return pre.payload;
      }
      SYNC_STATE.autoBackupAvailableForEmptyRecovery = false;
      return null;
    } catch (e) {
      return null;
    }
  }

  async function restoreLatestAutoBackup() {
    const rec = await idbGetKey(AUTO_BACKUP_KEY) || await idbGetKey(BACKUP_KEY);
    if (!rec || !rec.payload || !rec.payload.data) {
      showToast('Không tìm thấy bản sao lưu tự động trên máy này.', 'warning');
      return;
    }
    const base = createEmptyDB();
    const curSbUrl = DB.settings.supabaseUrl || '';
    const curSbKey = DB.settings.supabaseAnonKey || '';
    const curPin = DB.settings.pinHash || '';
    DB = { ...base, ...rec.payload.data, settings: { ...base.settings, ...(rec.payload.data.settings || {}) } };
    if (!DB.settings.supabaseUrl && curSbUrl) DB.settings.supabaseUrl = curSbUrl;
    if (!DB.settings.supabaseAnonKey && curSbKey) DB.settings.supabaseAnonKey = curSbKey;
    if (!DB.settings.pinHash && curPin) DB.settings.pinHash = curPin;
    ensureV2SchemaOnDB();
    ensureDefaultSelections();
    SYNC_STATE.autoBackupAvailableForEmptyRecovery = false;
    await saveDB(false);
    rebuildSyncSnapshot();
    if (RUNTIME.role === 'teacher') renderTeacherCurrentView();
    showToast('Đã khôi phục thành công từ bản sao lưu tự động!', 'success', 4500);
  }

  async function downloadLatestAutoBackupJSON() {
    const rec = await idbGetKey(AUTO_BACKUP_KEY) || await idbGetKey(BACKUP_KEY);
    if (!rec || !rec.payload || !rec.payload.data) {
      showToast('Chưa có bản sao lưu tự động.', 'info');
      return;
    }
    const blob = new Blob([JSON.stringify(rec.payload.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `lucky-class-auto-backup-${(rec.payload.createdAt || new Date().toISOString()).slice(0, 10)}.json`;
    a.click();
    showToast('Đã tải bản sao lưu tự động mới nhất!', 'success');
  }

  // Xuất sẵn file config.js để giáo viên chỉ việc kéo thả lên GitHub (không phải sửa code)
  function downloadGeneratedConfigJs() {
    const url = (document.getElementById('set-sb-url')?.value || DB.settings.supabaseUrl || '').trim();
    const key = (document.getElementById('set-sb-key')?.value || DB.settings.supabaseAnonKey || '').trim();
    if (!url || !key) {
      showToast('Hãy nhập Supabase Project URL và Anon Public Key trước khi tải config.js.', 'warning', 4500);
      return;
    }
    if (isServiceRoleKey(key)) {
      showToast('TỪ CHỐI TẠO FILE: Không được đưa khóa service_role vào config.js!', 'error', 6500);
      return;
    }
    const content = `/**\n * LUCKY CLASS - CẤU HÌNH KẾT NỐI SUPABASE DÙNG CHUNG CHO MỌI THIẾT BỊ\n * Đẩy file config.js này lên GitHub Pages cùng với index.html.\n * TUYỆT ĐỐI KHÔNG dán khóa service_role vào file này!\n */\nwindow.LUCKY_CLASS_CONFIG = {\n  supabaseUrl: ${JSON.stringify(url)},\n  supabaseAnonKey: ${JSON.stringify(key)},\n  configVersion: '2.0'\n};\n`;
    const blob = new Blob([content], { type: 'application/javascript;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'config.js';
    a.click();
    showToast('Đã tải file config.js sẵn! Hãy tải file này lên GitHub Pages cùng index.html.', 'success', 5500);
  }

  async function downloadPreUpgradeBackupJSON() {
    try {
      const rec = await idbGetKey(BACKUP_KEY);
      if (!rec || !rec.payload || !rec.payload.data) {
        if (typeof showToast === 'function') showToast('Chưa có bản sao lưu trước nâng cấp (có thể bạn đang dùng dữ liệu mới).', 'info');
        return;
      }
      const blob = new Blob([JSON.stringify(rec.payload.data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `lucky-class-pre-upgrade-backup-${(rec.payload.createdAt || new Date().toISOString()).slice(0, 10)}.json`;
      a.click();
      if (typeof showToast === 'function') showToast('Đã tải bản sao lưu trước nâng cấp!', 'success');
    } catch (err) {
      if (typeof showToast === 'function') showToast('Lỗi tải bản sao lưu: ' + err.message, 'error');
    }
  }

  async function restorePreUpgradeBackup() {
    try {
      const rec = await idbGetKey(BACKUP_KEY);
      if (!rec || !rec.payload || !rec.payload.data) {
        showToast('Không tìm thấy bản sao lưu trước nâng cấp.', 'warning');
        return;
      }
      confirmDialog(
        'Khôi phục bản sao lưu trước nâng cấp',
        `Khôi phục dữ liệu về thời điểm ${formatDateTime(rec.payload.createdAt)}? Thao tác này chỉ áp dụng trên máy hiện tại.`,
        async () => {
          const base = createEmptyDB();
          DB = { ...base, ...rec.payload.data, settings: { ...base.settings, ...(rec.payload.data.settings || {}) } };
          ensureV2SchemaOnDB();
          ensureDefaultSelections();
          await saveDB(false);
          rebuildSyncSnapshot();
          if (RUNTIME.role === 'teacher') renderTeacherCurrentView();
          showToast('Đã khôi phục dữ liệu trước nâng cấp thành công!', 'success');
        }
      );
    } catch (err) {
      showToast('Lỗi khôi phục: ' + err.message, 'error');
    }
  }

  // ---------- Snapshot & Dirty Tracking (ghi từng bản ghi thay vì push cả DB) ----------
  function recordSignature(item) {
    try {
      return JSON.stringify(item);
    } catch (e) {
      return String(item.updatedAt || '');
    }
  }

  function rebuildSyncSnapshot() {
    for (const col of ALL_COLLECTIONS) {
      const map = new Map();
      const list = Array.isArray(DB[col]) ? DB[col] : [];
      for (const item of list) {
        if (item && item.id) map.set(item.id, recordSignature(item));
      }
      SYNC_STATE.lastSyncedSnap[col] = map;
      SYNC_STATE.dirtyIds[col] = new Set();
    }
  }

  function markRecordDirty(collection, item) {
    if (!item || !item.id) return;
    item.updatedAt = new Date().toISOString();
    if (!SYNC_STATE.dirtyIds[collection]) SYNC_STATE.dirtyIds[collection] = new Set();
    SYNC_STATE.dirtyIds[collection].add(item.id);
  }

  function recordSoftDelete(collection, id) {
    if (!id) return;
    if (!DB._tombstones) DB._tombstones = {};
    if (!DB._tombstones[collection]) DB._tombstones[collection] = {};
    const nowIso = new Date().toISOString();
    DB._tombstones[collection][id] = nowIso;
    if (!SYNC_STATE.dirtyIds[collection]) SYNC_STATE.dirtyIds[collection] = new Set();
    SYNC_STATE.dirtyIds[collection].add(id);
    // Đẩy xóa mềm ngay nếu giáo viên đang kết nối cloud
    if (isCloudConfigured() && RUNTIME.teacherLoggedIn && RUNTIME.teacherToken) {
      softDeleteRecordOnCloud(collection, id, nowIso).catch(() => {});
    }
  }

  function isTombstoned(collection, id, remoteUpdatedAt) {
    const t = DB._tombstones && DB._tombstones[collection] && DB._tombstones[collection][id];
    if (!t) return false;
    if (!remoteUpdatedAt) return true;
    return new Date(t).getTime() >= new Date(remoteUpdatedAt).getTime();
  }

  function addTombstone(collection, id, deletedAt) {
    if (!id) return;
    if (!DB._tombstones) DB._tombstones = {};
    if (!DB._tombstones[collection]) DB._tombstones[collection] = {};
    const prev = DB._tombstones[collection][id];
    const ts = deletedAt || new Date().toISOString();
    if (!prev || new Date(ts).getTime() >= new Date(prev).getTime()) {
      DB._tombstones[collection][id] = ts;
    }
  }

  // ---------- Chuyển đổi Local <-> Supabase row ----------
  function toCloudRow(collection, item) {
    const nowIso = new Date().toISOString();
    const updatedAt = item.updatedAt || item.createdAt || nowIso;
    switch (collection) {
      case 'schools':
        return { id: item.id, name: item.name, updated_at: updatedAt, deleted_at: item.deletedAt || null };
      case 'grades':
        return { id: item.id, school_id: item.schoolId, name: item.name, updated_at: updatedAt, deleted_at: item.deletedAt || null };
      case 'classes':
        return {
          id: item.id, school_id: item.schoolId, grade_id: item.gradeId, name: item.name,
          description: item.description || '', accent_color: item.accentColor || '#2878F0',
          updated_at: updatedAt, deleted_at: item.deletedAt || null
        };
      case 'students':
        return {
          id: item.id, school_id: item.schoolId, grade_id: item.gradeId, class_id: item.classId,
          full_name: item.fullName, student_code: item.code || '', group_name: item.group || '',
          note: item.note || '', status: item.status || 'active',
          updated_at: updatedAt, deleted_at: item.deletedAt || null
        };
      case 'questions':
        return {
          id: item.id, class_id: item.classId || '', deck_name: item.deckName || 'Mặc định',
          subject: item.subject || 'Chung', chapter: item.chapter || '', topic: item.topic || '',
          q_type: item.qType, difficulty: item.difficulty || 'medium', content: item.content,
          options: item.options || [], sub_items: item.subItems || [], answer: item.answer ?? null,
          explanation: item.explanation || '', confidence: item.confidence || 'confirmed',
          confirmed: Boolean(item.confirmed), edited_by_teacher: Boolean(item.editedByTeacher),
          updated_at: updatedAt, deleted_at: item.deletedAt || null
        };
      case 'gameSessions':
        return {
          id: item.id, school_id: item.schoolId, grade_id: item.gradeId, class_id: item.classId,
          title: item.title, semester: item.semester || 'HK1', status: item.status || 'active',
          created_at: item.createdAt || nowIso, updated_at: updatedAt, deleted_at: item.deletedAt || null
        };
      case 'scoreHistory':
        return {
          id: item.id, session_id: item.sessionId, school_id: item.schoolId, grade_id: item.gradeId,
          class_id: item.classId, student_id: item.studentId, question_id: item.questionId || '',
          action_type: item.actionType, is_correct: item.isCorrect ?? null, delta: Number(item.delta || 0),
          reason: item.reason || '', wheel_label: item.wheelLabel || '', semester: item.semester || 'HK1',
          created_at: item.createdAt || nowIso, updated_at: updatedAt, deleted_at: item.deletedAt || null
        };
      case 'classPosts':
        return {
          id: item.id, school_id: item.schoolId, grade_id: item.gradeId, class_id: item.classId,
          post_type: item.postType, category: item.category || '', subject: item.subject || 'Chung',
          title: item.title, content: item.content || '', url: item.url || '',
          file_name: item.fileName || '', file_type: item.fileType || '', file_size: item.fileSize || 0,
          storage_path: item.storagePath || '',
          file_data_url: (item.fileDataUrl && item.fileDataUrl.length < 400000) ? item.fileDataUrl : '',
          due_date: item.dueDate || '', pinned: Boolean(item.pinned), hidden: Boolean(item.hidden),
          author_name: item.authorName || 'Giáo viên',
          created_at: item.createdAt || nowIso, updated_at: updatedAt, deleted_at: item.deletedAt || null
        };
      case 'assignments':
        return {
          id: item.id, title: item.title, description: item.description || '',
          subject: item.subject || 'Chung', status: item.status || 'draft',
          open_at: item.openAt || null, due_at: item.dueAt || null,
          allow_late: item.allowLate !== false,
          time_limit_min: Math.max(0, Number(item.timeLimitMin || 0)),
          max_attempts: Math.max(0, Number(item.maxAttempts ?? 1)),
          show_answers_mode: item.showAnswersMode || 'after_submit',
          true_false_mode: item.trueFalseMode || 'full',
          short_answer_tolerance: Number(item.shortAnswerTolerance ?? 0.01),
          access_code: item.accessCode || '',
          require_student_code: Boolean(item.requireStudentCode),
          questions_snapshot: Array.isArray(item.questionsSnapshot) ? item.questionsSnapshot : [],
          total_points: Number(item.totalPoints || 0),
          version: Number(item.version || 1),
          author_name: item.authorName || 'Giáo viên',
          created_at: item.createdAt || nowIso,
          updated_at: updatedAt,
          deleted_at: item.deletedAt || null
        };
      case 'assignmentClasses':
        return {
          id: item.id, assignment_id: item.assignmentId, class_id: item.classId,
          school_id: item.schoolId || '', grade_id: item.gradeId || '',
          created_at: item.createdAt || nowIso, updated_at: updatedAt, deleted_at: item.deletedAt || null
        };
      case 'assignmentAttempts':
        return {
          id: item.id, assignment_id: item.assignmentId, assignment_version: Number(item.assignmentVersion || 1),
          class_id: item.classId, student_id: item.studentId,
          attempt_number: Number(item.attemptNumber || 1),
          attempt_secret: item.attemptSecret || '',
          client_submission_id: item.clientSubmissionId || null,
          question_snapshot: item.questionSnapshot || [],
          answers: item.answers || {},
          item_results: item.itemResults || [],
          manual_grades: item.manualGrades || {},
          auto_score: Number(item.autoScore || 0),
          manual_score: Number(item.manualScore || 0),
          total_score: Number(item.totalScore || 0),
          max_score: Number(item.maxScore || 0),
          grading_status: item.gradingStatus || 'auto',
          status: item.status || 'in_progress',
          is_late: Boolean(item.isLate),
          started_at: item.startedAt || nowIso,
          submitted_at: item.submittedAt || null,
          teacher_feedback: item.teacherFeedback || '',
          updated_at: updatedAt,
          deleted_at: item.deletedAt || null
        };
      default:
        return item;
    }
  }

  function fromCloudRow(collection, r) {
    switch (collection) {
      case 'schools':
        return { id: r.id, name: r.name, updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null };
      case 'grades':
        return { id: r.id, schoolId: r.school_id, name: r.name, updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null };
      case 'classes':
        return {
          id: r.id, schoolId: r.school_id, gradeId: r.grade_id, name: r.name,
          description: r.description || '', accentColor: r.accent_color || '#2878F0',
          updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'students':
        return {
          id: r.id, schoolId: r.school_id, gradeId: r.grade_id, classId: r.class_id,
          fullName: r.full_name, code: r.student_code || '', group: r.group_name || '',
          note: r.note || '', status: r.status || 'active',
          updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'questions':
        return {
          id: r.id, classId: r.class_id || '', deckName: r.deck_name, subject: r.subject,
          chapter: r.chapter, topic: r.topic, qType: r.q_type, difficulty: r.difficulty,
          content: r.content, options: r.options || [], subItems: r.sub_items || [],
          answer: r.answer, explanation: r.explanation || '', confidence: r.confidence || 'confirmed',
          confirmed: r.confirmed, editedByTeacher: r.edited_by_teacher,
          updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'gameSessions':
        return {
          id: r.id, schoolId: r.school_id, gradeId: r.grade_id, classId: r.class_id,
          title: r.title, semester: r.semester || 'HK1', status: r.status || 'active',
          createdAt: r.created_at, updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'scoreHistory':
        return {
          id: r.id, sessionId: r.session_id, schoolId: r.school_id, gradeId: r.grade_id,
          classId: r.class_id, studentId: r.student_id, questionId: r.question_id || '',
          actionType: r.action_type, isCorrect: r.is_correct, delta: Number(r.delta || 0),
          reason: r.reason || '', wheelLabel: r.wheel_label || '', semester: r.semester || 'HK1',
          createdAt: r.created_at, updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'classPosts':
        return {
          id: r.id, schoolId: r.school_id, gradeId: r.grade_id, classId: r.class_id,
          postType: r.post_type, category: r.category, subject: r.subject, title: r.title,
          content: r.content, url: r.url, fileName: r.file_name, fileType: r.file_type,
          fileSize: r.file_size, storagePath: r.storage_path, fileDataUrl: r.file_data_url,
          dueDate: r.due_date, pinned: r.pinned, hidden: r.hidden, authorName: r.author_name,
          createdAt: r.created_at, updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'assignments':
        return {
          id: r.id, title: r.title, description: r.description || '',
          subject: r.subject || 'Chung', status: r.status || 'draft',
          openAt: r.open_at || '', dueAt: r.due_at || '',
          allowLate: r.allow_late !== false,
          timeLimitMin: Number(r.time_limit_min || 0),
          maxAttempts: Number(r.max_attempts ?? 1),
          showAnswersMode: r.show_answers_mode || 'after_submit',
          trueFalseMode: r.true_false_mode || 'full',
          shortAnswerTolerance: Number(r.short_answer_tolerance ?? 0.01),
          accessCode: r.access_code || '',
          requireStudentCode: Boolean(r.require_student_code),
          questionsSnapshot: Array.isArray(r.questions_snapshot) ? r.questions_snapshot : [],
          totalPoints: Number(r.total_points || 0),
          version: Number(r.version || 1),
          authorName: r.author_name || 'Giáo viên',
          createdAt: r.created_at, updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'assignmentClasses':
        return {
          id: r.id, assignmentId: r.assignment_id, classId: r.class_id,
          schoolId: r.school_id || '', gradeId: r.grade_id || '',
          createdAt: r.created_at, updatedAt: r.updated_at || r.created_at || '', deletedAt: r.deleted_at || null
        };
      case 'assignmentAttempts':
        return {
          id: r.id, assignmentId: r.assignment_id, assignmentVersion: Number(r.assignment_version || 1),
          classId: r.class_id, studentId: r.student_id,
          attemptNumber: Number(r.attempt_number || 1),
          attemptSecret: r.attempt_secret || '',
          clientSubmissionId: r.client_submission_id || null,
          questionSnapshot: r.question_snapshot || [],
          answers: r.answers || {},
          itemResults: r.item_results || [],
          manualGrades: r.manual_grades || {},
          autoScore: Number(r.auto_score || 0),
          manualScore: Number(r.manual_score || 0),
          totalScore: Number(r.total_score || 0),
          maxScore: Number(r.max_score || 0),
          gradingStatus: r.grading_status || 'auto',
          status: r.status || 'in_progress',
          isLate: Boolean(r.is_late),
          startedAt: r.started_at, submittedAt: r.submitted_at || null,
          teacherFeedback: r.teacher_feedback || '',
          updatedAt: r.updated_at || r.started_at || '', deletedAt: r.deleted_at || null
        };
      default:
        return r;
    }
  }

  // ---------- Tải phân trang 1000 dòng/trang + kiểm tra lỗi nghiêm ngặt ----------
  async function fetchAllRows(sb, table, orderCol = 'id', ascending = true) {
    const all = [];
    let from = 0;
    while (true) {
      const to = from + PAGE_SIZE - 1;
      const { data, error } = await sb
        .from(table)
        .select('*')
        .order(orderCol, { ascending })
        .range(from, to);
      if (error) {
        const err = new Error(`Lỗi tải bảng ${table}: ${error.message || JSON.stringify(error)}`);
        err.table = table;
        err.code = error.code;
        throw err;
      }
      const chunk = Array.isArray(data) ? data : [];
      all.push(...chunk);
      if (chunk.length < PAGE_SIZE) break;
      from += PAGE_SIZE;
    }
    return all;
  }

  function isMissingColumnError(err) {
    const msg = String(err && (err.message || err)).toLowerCase();
    return msg.includes('deleted_at') || msg.includes('updated_at') || msg.includes('does not exist') || msg.includes('42703') || msg.includes('pgrst204');
  }

  // ---------- Đẩy 1 bản ghi lên Cloud ----------
  async function upsertRecordOnCloud(collection, item) {
    const sb = getSupabaseClient(true);
    if (!sb || !RUNTIME.teacherLoggedIn || !RUNTIME.teacherToken) return false;
    const table = TABLE_MAP[collection];
    const row = toCloudRow(collection, item);
    const { error } = await sb.from(table).upsert(row, { onConflict: 'id' });
    if (error) throw error;
    if (!SYNC_STATE.lastSyncedSnap[collection]) SYNC_STATE.lastSyncedSnap[collection] = new Map();
    SYNC_STATE.lastSyncedSnap[collection].set(item.id, recordSignature(item));
    if (SYNC_STATE.dirtyIds[collection]) SYNC_STATE.dirtyIds[collection].delete(item.id);
    return true;
  }

  async function softDeleteRecordOnCloud(collection, id, deletedAtIso) {
    const sb = getSupabaseClient(true);
    if (!sb || !RUNTIME.teacherLoggedIn || !RUNTIME.teacherToken) return false;
    const table = TABLE_MAP[collection];
    const nowIso = deletedAtIso || new Date().toISOString();
    const { error } = await sb
      .from(table)
      .update({ deleted_at: nowIso, updated_at: nowIso })
      .eq('id', id);
    if (error) {
      if (isMissingColumnError(error)) {
        // Nếu giáo viên chưa chạy migration v2 thì không âm thầm xóa cứng mà báo rõ
        throw new Error(`Chưa chạy file supabase-migration-v2.sql (thiếu cột deleted_at ở bảng ${table}).`);
      }
      throw error;
    }
    if (SYNC_STATE.lastSyncedSnap[collection]) SYNC_STATE.lastSyncedSnap[collection].delete(id);
    if (SYNC_STATE.dirtyIds[collection]) SYNC_STATE.dirtyIds[collection].delete(id);
    return true;
  }

  // ---------- Đồng bộ các bản ghi đã thay đổi (Incremental Push) ----------
  async function pushDirtyRecordsToCloud(allowWhileSyncing = false) {
    if (!isCloudConfigured() || !RUNTIME.teacherLoggedIn || !RUNTIME.teacherToken) return { pushed: 0, deleted: 0 };
    if (SYNC_STATE.isSyncing && !allowWhileSyncing) return { pushed: 0, deleted: 0 };
    const sb = getSupabaseClient(true);
    if (!sb) return { pushed: 0, deleted: 0 };

    let pushed = 0;
    let deleted = 0;
    const errors = [];

    for (const col of ALL_COLLECTIONS) {
      const table = TABLE_MAP[col];
      const currentList = Array.isArray(DB[col]) ? DB[col] : [];
      const snap = SYNC_STATE.lastSyncedSnap[col] || new Map();
      const currentIds = new Set();
      const toUpsert = [];

      for (const item of currentList) {
        if (!item || !item.id) continue;
        currentIds.add(item.id);
        const sig = recordSignature(item);
        if (!snap.has(item.id) || snap.get(item.id) !== sig) {
          if (!item.updatedAt) item.updatedAt = new Date().toISOString();
          toUpsert.push(item);
        }
      }

      // Phát hiện ID đã bị xóa cục bộ để gửi xóa mềm
      const toSoftDelete = [];
      for (const oldId of snap.keys()) {
        if (!currentIds.has(oldId)) {
          const ts = (DB._tombstones && DB._tombstones[col] && DB._tombstones[col][oldId]) || new Date().toISOString();
          addTombstone(col, oldId, ts);
          toSoftDelete.push({ id: oldId, ts });
        }
      }

      if (toUpsert.length) {
        // Chia lô 200 bản ghi để an toàn kích thước request
        for (let i = 0; i < toUpsert.length; i += 200) {
          const chunk = toUpsert.slice(i, i + 200);
          const rows = chunk.map(x => toCloudRow(col, x));
          const { error } = await sb.from(table).upsert(rows, { onConflict: 'id' });
          if (error) {
            errors.push(`${table}: ${error.message}`);
            continue;
          }
          for (const x of chunk) {
            snap.set(x.id, recordSignature(x));
            pushed++;
          }
        }
      }

      for (const d of toSoftDelete) {
        try {
          await softDeleteRecordOnCloud(col, d.id, d.ts);
          deleted++;
        } catch (err) {
          errors.push(`${table} (delete): ${err.message}`);
        }
      }

      SYNC_STATE.lastSyncedSnap[col] = snap;
    }

    // Đồng bộ cấu hình vòng quay (nhỏ)
    try {
      const { error } = await sb.from('app_config').upsert([
        { key: 'bonusWheel', value: DB.bonusWheel },
        { key: 'penaltyWheel', value: DB.penaltyWheel },
        { key: 'challengeWheel', value: DB.challengeWheel }
      ], { onConflict: 'key' });
      if (error) errors.push('app_config: ' + error.message);
    } catch (e) {}

    if (errors.length) {
      SYNC_STATE.lastError = errors.join(' | ');
      console.warn('[LuckySyncV2] Một số bản ghi chưa đẩy được:', errors);
    } else {
      SYNC_STATE.lastError = '';
      SYNC_STATE.lastSyncAt = new Date().toISOString();
    }
    return { pushed, deleted, errors };
  }

  // ---------- Hợp nhất thông minh theo ID + xử lý xung đột ----------
  function contentDiffers(col, a, b) {
    const clean = (x) => {
      const c = { ...x };
      delete c.updatedAt;
      delete c.deletedAt;
      delete c.createdAt;
      // Bỏ qua fileDataUrl cục bộ khi bị rút gọn trên cloud
      if (col === 'classPosts' && c.fileDataUrl && c.fileDataUrl.length >= 400000) {
        c.fileDataUrl = '__large__';
      }
      return JSON.stringify(c);
    };
    return clean(a) !== clean(b);
  }

  function mergeCollectionArrays(col, localList, remoteRows) {
    const merged = [];
    const conflicts = [];
    const localMap = new Map(localList.filter(x => x && x.id).map(x => [x.id, x]));
    const remoteMap = new Map();

    for (const r of remoteRows) {
      const item = fromCloudRow(col, r);
      if (r.deleted_at) {
        addTombstone(col, item.id, r.deleted_at);
        // Nếu bản cục bộ cũ hơn thời điểm xóa trên cloud thì không giữ lại
        const loc = localMap.get(item.id);
        if (loc && new Date(loc.updatedAt || 0).getTime() <= new Date(r.deleted_at).getTime()) {
          localMap.delete(item.id);
        }
        continue;
      }
      remoteMap.set(item.id, item);
    }

    const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
    for (const id of allIds) {
      const loc = localMap.get(id);
      const rem = remoteMap.get(id);

      // Nếu đã bị xóa mềm mới hơn cả bản rem
      if (rem && isTombstoned(col, id, rem.updatedAt)) continue;
      if (loc && !rem) {
        if (isTombstoned(col, id, loc.updatedAt)) continue;
        merged.push(loc);
        continue;
      }
      if (!loc && rem) {
        merged.push(rem);
        continue;
      }
      // Cả local và cloud đều có bản ghi cùng ID
      if (!contentDiffers(col, loc, rem)) {
        const newer = new Date(rem.updatedAt || 0) >= new Date(loc.updatedAt || 0) ? rem : loc;
        merged.push(newer);
      } else {
        // Phát hiện xung đột dữ liệu thật sự -> hỏi giáo viên!
        conflicts.push({
          collection: col,
          id,
          local: loc,
          remote: rem,
          label: loc.fullName || loc.title || loc.name || (loc.content ? String(loc.content).slice(0, 60) : id)
        });
        // Tạm giữ bản local an toàn trong lúc chờ giáo viên chọn
        merged.push(loc);
      }
    }

    return { merged, conflicts };
  }

  function showConflictResolutionModal(conflicts, onDone) {
    if (!conflicts.length) {
      onDone();
      return;
    }
    const colLabel = {
      schools: 'Trường', grades: 'Khối', classes: 'Lớp', students: 'Học sinh',
      questions: 'Câu hỏi', gameSessions: 'Buổi chơi', scoreHistory: 'Điểm',
      classPosts: 'Bài đăng', assignments: 'Bài tập', assignmentClasses: 'Gán lớp', assignmentAttempts: 'Bài nộp'
    };
    const choices = conflicts.map(() => 'remote');

    openDynamicModal(`
      <h3 style="margin:0 0 8px;">Phát hiện ${conflicts.length} bản ghi xung đột giữa Máy này &amp; Cloud</h3>
      <p class="text-sub" style="margin:0 0 14px;font-size:13.5px;">Cả dữ liệu trên máy và trên Supabase đều có cùng mã ID nhưng khác nội dung. Hãy chọn bản muốn giữ lại cho từng mục (không có dữ liệu nào bị xóa tự động):</p>
      <div style="max-height:360px;overflow-y:auto;display:grid;gap:10px;" class="mb-3">
        ${conflicts.map((cf, idx) => `
          <div class="card" style="padding:12px;background:rgba(8,15,31,0.7);">
            <div class="flex items-center justify-between flex-wrap gap-2 mb-2">
              <span class="badge badge-warning">${escapeHtml(colLabel[cf.collection] || cf.collection)}</span>
              <strong style="font-size:14px;">${escapeHtml(cf.label)}</strong>
            </div>
            <div class="grid grid-2" style="gap:8px;font-size:12.5px;">
              <label style="cursor:pointer;padding:8px;border:1px solid var(--border);border-radius:10px;">
                <input type="radio" name="cf_${idx}" value="local" onchange="window.__lcConflictChoices[${idx}]='local'" />
                <strong class="text-cyan">Giữ trên máy này</strong><br/>
                <span class="text-muted">Cập nhật: ${escapeHtml(formatDateTime(cf.local.updatedAt || ''))}</span>
              </label>
              <label style="cursor:pointer;padding:8px;border:1px solid var(--border);border-radius:10px;">
                <input type="radio" name="cf_${idx}" value="remote" checked onchange="window.__lcConflictChoices[${idx}]='remote'" />
                <strong class="text-success">Giữ trên Cloud</strong><br/>
                <span class="text-muted">Cập nhật: ${escapeHtml(formatDateTime(cf.remote.updatedAt || ''))}</span>
              </label>
            </div>
          </div>
        `).join('')}
      </div>
      <div class="flex gap-2 flex-wrap" style="justify-content:flex-end;">
        <button class="btn btn-outline btn-sm" onclick="window.__lcApplyAllConflicts('local')">Chọn tất cả Máy này</button>
        <button class="btn btn-outline btn-sm" onclick="window.__lcApplyAllConflicts('remote')">Chọn tất cả Cloud</button>
        <button class="btn btn-primary" onclick="window.__lcApplyConflicts()">Áp dụng lựa chọn</button>
      </div>
    `, 'modal-lg');

    global.__lcConflictChoices = choices;
    global.__lcApplyAllConflicts = (side) => {
      conflicts.forEach((_, idx) => {
        choices[idx] = side;
        const radio = document.querySelector(`input[name="cf_${idx}"][value="${side}"]`);
        if (radio) radio.checked = true;
      });
    };
    global.__lcApplyConflicts = async () => {
      for (let i = 0; i < conflicts.length; i++) {
        const cf = conflicts[i];
        const chosen = choices[i] === 'local' ? cf.local : cf.remote;
        const list = DB[cf.collection];
        const pos = list.findIndex(x => x.id === cf.id);
        if (pos >= 0) {
          chosen.updatedAt = new Date().toISOString();
          list[pos] = chosen;
        }
      }
      closeDynamicModal();
      await saveDB(false);
      await pushDirtyRecordsToCloud();
      onDone();
    };
  }

  // ---------- Đồng bộ Cloud an toàn (thay thế syncFromCloudIfConfigured cũ) ----------
  async function safeSyncFromCloud(notify = false) {
    const cfg = getEffectiveSupabaseConfig();
    if (cfg.blockedServiceRole) {
      if (notify) showToast('CẢNH BÁO: Phát hiện khóa service_role! Đã chặn kết nối vì lý do bảo mật.', 'error', 6000);
      return false;
    }
    if (!cfg.configured) {
      if (notify) showToast('Chưa cấu hình Supabase. Đang dùng dữ liệu cục bộ.', 'info');
      return false;
    }
    if (SYNC_STATE.isSyncing) return false;
    SYNC_STATE.isSyncing = true;

    try {
      const sb = getSupabaseClient(RUNTIME.teacherLoggedIn && Boolean(RUNTIME.teacherToken));

      // --- Chế độ HỌC SINH (RLS đã siết): chỉ tải danh mục Trường/Khối/Lớp, bài đăng & vòng quay ---
      if (!RUNTIME.teacherLoggedIn || !RUNTIME.teacherToken) {
        const [schools, grades, classes, posts, cfgRows] = await Promise.all([
          fetchAllRows(sb, 'schools', 'created_at', true),
          fetchAllRows(sb, 'grades', 'created_at', true),
          fetchAllRows(sb, 'classes', 'created_at', true),
          fetchAllRows(sb, 'class_posts', 'created_at', false),
          fetchAllRows(sb, 'app_config', 'key', true)
        ]);

        // Hợp nhất theo ID thay vì ghi đè — bảo vệ dữ liệu cục bộ chưa kịp đẩy của giáo viên khi chưa đăng nhập
        const cloudHasHierarchy = schools.length > 0 || classes.length > 0;
        if (cloudHasHierarchy) {
          const mergeSafe = (col, localArr, remRows, filterFn) => {
            const { merged } = mergeCollectionArrays(col, localArr || [], remRows || []);
            return filterFn ? merged.filter(filterFn) : merged;
          };
          DB.schools = mergeSafe('schools', DB.schools, schools);
          DB.grades = mergeSafe('grades', DB.grades, grades);
          DB.classes = mergeSafe('classes', DB.classes, classes);
          DB.classPosts = mergeSafe('classPosts', DB.classPosts, posts, p => !p.hidden);
        }
        if (Array.isArray(cfgRows)) {
          for (const row of cfgRows) {
            if (row.key === 'bonusWheel' && Array.isArray(row.value)) DB.bonusWheel = row.value;
            if (row.key === 'penaltyWheel' && Array.isArray(row.value)) DB.penaltyWheel = row.value;
            if (row.key === 'challengeWheel' && Array.isArray(row.value)) DB.challengeWheel = row.value;
          }
        }
        ensureDefaultSelections();
        await saveDB(false);
        SYNC_STATE.lastSyncAt = new Date().toISOString();
        SYNC_STATE.lastError = '';
        if (RUNTIME.role === 'student') renderStudentCurrentView();
        if (notify) showToast('Đã cập nhật dữ liệu lớp học mới nhất!', 'success');
        return true;
      }

      // --- Chế độ GIÁO VIÊN (có x-teacher-token hợp lệ): tải toàn bộ phân trang & kiểm tra lỗi TỪNG bảng ---
      const [
        schools, grades, classes, students,
        questions, sessions, scores, posts, cfgRows
      ] = await Promise.all([
        fetchAllRows(sb, 'schools', 'created_at', true),
        fetchAllRows(sb, 'grades', 'created_at', true),
        fetchAllRows(sb, 'classes', 'created_at', true),
        fetchAllRows(sb, 'students', 'full_name', true),
        fetchAllRows(sb, 'questions', 'created_at', true),
        fetchAllRows(sb, 'game_sessions', 'created_at', false),
        fetchAllRows(sb, 'score_history', 'created_at', false),
        fetchAllRows(sb, 'class_posts', 'created_at', false),
        fetchAllRows(sb, 'app_config', 'key', true)
      ]);

      // Tải 3 bảng bài tập mới (nếu giáo viên chưa chạy migration v2 thì cảnh báo nhẹ, không phá dữ liệu cũ)
      let assignments = null, assignmentClasses = null, assignmentAttempts = null;
      let v2TablesMissing = false;
      try {
        [assignments, assignmentClasses, assignmentAttempts] = await Promise.all([
          fetchAllRows(sb, 'assignments', 'created_at', false),
          fetchAllRows(sb, 'assignment_classes', 'created_at', false),
          fetchAllRows(sb, 'assignment_attempts', 'started_at', false)
        ]);
      } catch (e) {
        v2TablesMissing = true;
        console.warn('[LuckySyncV2] Bảng bài tập V2 chưa có trên Supabase:', e.message);
      }

      const activeCount = (arr) => (arr || []).filter(r => !r.deleted_at).length;
      const cloudCoreCount =
        activeCount(schools) + activeCount(grades) + activeCount(classes) +
        activeCount(students) + activeCount(questions) + activeCount(sessions) +
        activeCount(scores) + activeCount(posts);
      const localCoreCount = hasAnyCoreData(DB) ? 1 : 0;

      // TRƯỜNG HỢP 1: Cloud RỖNG nhưng máy có dữ liệu -> ĐẨY cục bộ lên, KHÔNG BAO GIỜ xóa cục bộ!
      if (cloudCoreCount === 0 && localCoreCount > 0) {
        rebuildSyncSnapshot();
        // Xóa snapshot để pushDirtyRecordsToCloud nhận diện toàn bộ bản cục bộ là mới
        for (const col of CORE_COLLECTIONS) SYNC_STATE.lastSyncedSnap[col] = new Map();
        const res = await pushDirtyRecordsToCloud(true);
        if (notify) {
          showToast(
            res.errors && res.errors.length
              ? `Cloud đang rỗng. Đã giữ nguyên dữ liệu cục bộ, một số mục chưa đẩy được: ${res.errors[0]}`
              : `Cloud đang rỗng → đã giữ nguyên và đẩy ${res.pushed} bản ghi cục bộ lên Supabase!`,
            res.errors && res.errors.length ? 'warning' : 'success',
            5000
          );
        }
        SYNC_STATE.lastSyncAt = new Date().toISOString();
        return true;
      }

      // TRƯỜNG HỢP 2: Cloud cũng rỗng & local rỗng -> không làm gì
      if (cloudCoreCount === 0 && localCoreCount === 0) {
        rebuildSyncSnapshot();
        SYNC_STATE.lastSyncAt = new Date().toISOString();
        if (notify) showToast('Cả máy này và Supabase đều chưa có dữ liệu.', 'info');
        return true;
      }

      // TRƯỜNG HỢP 3: Hợp nhất theo ID + updated_at + xóa mềm (hỏi GV nếu có xung đột)
      const remoteBundle = {
        schools, grades, classes, students,
        questions, gameSessions: sessions, scoreHistory: scores, classPosts: posts
      };
      if (!v2TablesMissing) {
        remoteBundle.assignments = assignments;
        remoteBundle.assignmentClasses = assignmentClasses;
        remoteBundle.assignmentAttempts = assignmentAttempts;
      }

      const allConflicts = [];
      const nextDB = {};
      for (const col of Object.keys(remoteBundle)) {
        const { merged, conflicts } = mergeCollectionArrays(col, DB[col] || [], remoteBundle[col] || []);
        nextDB[col] = merged;
        allConflicts.push(...conflicts);
      }

      for (const col of Object.keys(nextDB)) {
        DB[col] = nextDB[col];
      }

      if (Array.isArray(cfgRows)) {
        for (const row of cfgRows) {
          if (row.key === 'bonusWheel' && Array.isArray(row.value)) DB.bonusWheel = row.value;
          if (row.key === 'penaltyWheel' && Array.isArray(row.value)) DB.penaltyWheel = row.value;
          if (row.key === 'challengeWheel' && Array.isArray(row.value)) DB.challengeWheel = row.value;
        }
      }

      ensureDefaultSelections();
      await saveDB(false);
      // Đặt snapshot chỉ từ dữ liệu cloud để các bản ghi chỉ có trên máy được đẩy lên
      for (const col of Object.keys(remoteBundle)) {
        const map = new Map();
        for (const r of (remoteBundle[col] || [])) {
          if (r && !r.deleted_at) map.set(r.id, recordSignature(fromCloudRow(col, r)));
        }
        SYNC_STATE.lastSyncedSnap[col] = map;
      }

      if (allConflicts.length > 0 && RUNTIME.role === 'teacher') {
        showConflictResolutionModal(allConflicts, () => {
          rebuildSyncSnapshot();
          renderTeacherCurrentView();
          showToast('Đã hợp nhất xong các xung đột dữ liệu!', 'success');
        });
      } else {
        await pushDirtyRecordsToCloud(true);
        SYNC_STATE.lastSyncAt = new Date().toISOString();
        SYNC_STATE.lastError = v2TablesMissing ? 'Chưa chạy file supabase-migration-v2.sql trên Supabase.' : '';
        if (notify) {
          showToast(
            v2TablesMissing
              ? 'Đã đồng bộ dữ liệu cũ! Vui lòng chạy supabase-migration-v2.sql để bật Bài tập trực tuyến.'
              : 'Đã đồng bộ an toàn & hợp nhất dữ liệu từ Supabase!',
            v2TablesMissing ? 'warning' : 'success',
            4500
          );
        }
        if (RUNTIME.role === 'teacher') renderTeacherCurrentView();
      }
      return true;
    } catch (err) {
      SYNC_STATE.lastError = err.message || String(err);
      if (notify) showToast('Lỗi đồng bộ Supabase (đã giữ nguyên dữ liệu cục bộ): ' + SYNC_STATE.lastError, 'error', 5500);
      return false;
    } finally {
      SYNC_STATE.isSyncing = false;
      updateSyncBadges();
    }
  }

  // ---------- Hàng đợi nộp bài ngoại tuyến (chống mất bài & nộp trùng) ----------
  async function loadOfflineQueue() {
    try {
      const rec = await idbGetKey(OFFLINE_QUEUE_KEY);
      const q = (rec && Array.isArray(rec.payload)) ? rec.payload : [];
      SYNC_STATE.pendingQueueCount = q.length;
      return q;
    } catch (e) {
      return [];
    }
  }

  async function saveOfflineQueue(queue) {
    SYNC_STATE.pendingQueueCount = queue.length;
    await idbPutKey(OFFLINE_QUEUE_KEY, queue);
    updateOfflineQueueBanner();
  }

  async function enqueueOfflineSubmission(entry) {
    const queue = await loadOfflineQueue();
    const existingIdx = queue.findIndex(x => x.clientSubmissionId === entry.clientSubmissionId);
    if (existingIdx >= 0) queue[existingIdx] = entry;
    else queue.push(entry);
    await saveOfflineQueue(queue);
    return queue.length;
  }

  async function removeFromOfflineQueue(clientSubmissionId) {
    const queue = await loadOfflineQueue();
    const next = queue.filter(x => x.clientSubmissionId !== clientSubmissionId);
    await saveOfflineQueue(next);
  }

  async function flushOfflineSubmissionQueue(notify = false) {
    if (SYNC_STATE.isFlushingQueue) return;
    const queue = await loadOfflineQueue();
    if (!queue.length) {
      updateOfflineQueueBanner();
      return;
    }
    const cfg = getEffectiveSupabaseConfig();
    if (!cfg.configured || !navigator.onLine) {
      updateOfflineQueueBanner();
      return;
    }

    SYNC_STATE.isFlushingQueue = true;
    let sent = 0;
    const remaining = [];
    try {
      const sb = getSupabaseClient(false);
      for (const item of queue) {
        try {
          const { data, error } = await sb.rpc('student_submit_attempt', {
            p_attempt_id: item.attemptId,
            p_attempt_secret: item.attemptSecret,
            p_answers: item.answers,
            p_client_submission_id: item.clientSubmissionId
          });
          if (error) throw error;
          if (data && data.ok) {
            sent++;
            // Lưu kết quả vừa nộp thành công vào lịch sử cục bộ của máy HS nếu có callback
            if (typeof global.LuckyAssignmentsV2?.onQueuedSubmissionSynced === 'function') {
              global.LuckyAssignmentsV2.onQueuedSubmissionSynced(item, data.result);
            }
          } else {
            item.lastError = (data && data.error) || 'Không gửi được';
            item.retries = (item.retries || 0) + 1;
            remaining.push(item);
          }
        } catch (err) {
          item.lastError = err.message || String(err);
          item.retries = (item.retries || 0) + 1;
          remaining.push(item);
        }
      }
      await saveOfflineQueue(remaining);
      if (sent > 0 && typeof showToast === 'function') {
        showToast(`Đã tự động gửi lại thành công ${sent} bài làm lưu tạm trên máy!`, 'success', 4500);
      } else if (notify && remaining.length > 0 && typeof showToast === 'function') {
        showToast(`Vẫn còn ${remaining.length} bài làm chưa gửi được. Hệ thống sẽ tự thử lại khi có mạng.`, 'warning', 4500);
      }
    } finally {
      SYNC_STATE.isFlushingQueue = false;
    }
  }

  function updateOfflineQueueBanner() {
    let el = document.getElementById('lc-offline-queue-banner');
    if (SYNC_STATE.pendingQueueCount <= 0) {
      if (el) el.remove();
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'lc-offline-queue-banner';
      el.style.cssText = 'position:fixed;bottom:14px;left:14px;right:14px;max-width:520px;z-index:950;background:rgba(30,22,12,0.96);border:1px solid rgba(255,184,77,0.6);color:#FFE2A8;padding:12px 16px;border-radius:14px;box-shadow:0 12px 28px rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13.5px;';
      document.body.appendChild(el);
    }
    el.innerHTML = `
      <div><strong>Chưa gửi được ${SYNC_STATE.pendingQueueCount} bài làm</strong> — Đã giữ an toàn trên máy này, sẽ tự gửi lại khi có mạng (không tạo trùng).</div>
      <button class="btn btn-sm btn-warning" onclick="LuckySyncV2.flushOfflineSubmissionQueue(true)">Thử gửi lại</button>
    `;
  }

  // ---------- Giới hạn nhập sai PIN cho chế độ cục bộ ----------
  function getLocalPinLockState() {
    try {
      const raw = localStorage.getItem(LOCAL_PIN_LOCK_KEY);
      return raw ? JSON.parse(raw) : { failed: 0, lockedUntil: 0 };
    } catch (e) {
      return { failed: 0, lockedUntil: 0 };
    }
  }

  function recordLocalPinFailure() {
    const st = getLocalPinLockState();
    st.failed = (st.failed || 0) + 1;
    if (st.failed >= 5) {
      const mins = st.failed >= 10 ? 15 : 5;
      st.lockedUntil = Date.now() + mins * 60000;
    }
    try { localStorage.setItem(LOCAL_PIN_LOCK_KEY, JSON.stringify(st)); } catch (e) {}
    return st;
  }

  function resetLocalPinLock() {
    try { localStorage.removeItem(LOCAL_PIN_LOCK_KEY); } catch (e) {}
  }

  // Tự lắng nghe sự kiện có mạng trở lại
  global.addEventListener('online', () => {
    flushOfflineSubmissionQueue(false);
  });

  // Kiểm tra hàng đợi mỗi 15s nếu còn bài chờ gửi
  setInterval(() => {
    if (SYNC_STATE.pendingQueueCount > 0 && navigator.onLine) {
      flushOfflineSubmissionQueue(false);
    }
  }, 15000);

  global.LuckySyncV2 = {
    SYNC_STATE,
    CORE_COLLECTIONS,
    NEW_COLLECTIONS,
    ALL_COLLECTIONS,
    TABLE_MAP,
    BACKUP_KEY,
    AUTO_BACKUP_KEY,
    OFFLINE_QUEUE_KEY,
    detectSupabaseKeyRole,
    isServiceRoleKey,
    getEffectiveSupabaseConfig,
    idbGetKey,
    idbPutKey,
    countDBRecords,
    hasAnyCoreData,
    ensureV2SchemaOnDB,
    ensurePreUpgradeBackup,
    saveAutoRollingBackup,
    inspectAutoRollingBackup,
    restoreLatestAutoBackup,
    downloadLatestAutoBackupJSON,
    downloadGeneratedConfigJs,
    downloadPreUpgradeBackupJSON,
    restorePreUpgradeBackup,
    rebuildSyncSnapshot,
    markRecordDirty,
    recordSoftDelete,
    addTombstone,
    isTombstoned,
    toCloudRow,
    fromCloudRow,
    fetchAllRows,
    upsertRecordOnCloud,
    softDeleteRecordOnCloud,
    pushDirtyRecordsToCloud,
    safeSyncFromCloud,
    loadOfflineQueue,
    saveOfflineQueue,
    enqueueOfflineSubmission,
    removeFromOfflineQueue,
    flushOfflineSubmissionQueue,
    updateOfflineQueueBanner,
    getLocalPinLockState,
    recordLocalPinFailure,
    resetLocalPinLock
  };
})(window);
