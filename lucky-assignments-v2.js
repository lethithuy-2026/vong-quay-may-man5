/**
 * LUCKY CLASS V2 - BÀI TẬP TRỰC TUYẾN (GIÁO VIÊN, HỌC SINH & THỐNG KÊ 5S)
 * ------------------------------------------------------------------------
 * - Tách riêng khỏi class_posts (bài tập cũ vẫn hiển thị nguyên vẹn).
 * - Tách riêng khỏi score_history (KHÔNG tự cộng vào điểm vòng quay).
 * - Giáo viên: tạo từ ngân hàng hoặc soạn mới, gán nhiều lớp, lưu nháp,
 *   giao bài, sửa (lưu bản chụp đề), đóng/mở, nhân bản, chấm tự luận, xuất Excel.
 * - Học sinh: đối chiếu tên/lớp không dấu, chọn tổ/mã HS nếu trùng tên,
 *   lưu nháp, xác nhận nộp, ngoại tuyến tự gửi lại không trùng lặp.
 * - Bảo mật: mọi truy vấn của HS đi qua RPC; máy HS KHÔNG nhận đáp án trước khi nộp.
 * - Thống kê trực tiếp mỗi 5 giây qua RPC teacher_get_assignment_stats (header x-teacher-token).
 */
(function (global) {
  'use strict';

  const SUPPORTED_AUTO_TYPES = ['single', 'multiple', 'true_false', 'short_answer'];
  const SUPPORTED_ALL_TYPES = [...SUPPORTED_AUTO_TYPES, 'essay'];
  const BLOCKED_TYPES = ['matching', 'ordering', 'fill_blank'];
  const STU_RECEIPTS_KEY = 'lc_student_attempt_receipts_v2';
  const STU_DRAFT_PREFIX = 'lc_student_draft_v2_';

  const ASSIGN_UI = {
    view: 'list', // 'list' | 'stats'
    selectedAssignmentId: '',
    statsClassId: '',
    statsData: null,
    statsError: '',
    statsLastUpdated: '',
    statsLiveEnabled: true,
    statsTimer: null,
    filterStatus: 'all',
    filterClassId: 'ALL',
    // Editor state
    editorDraft: null,
    editorMode: 'new', // 'new' | 'edit'
    editorBankSearch: '',
    editorBankType: '',
    // Student state
    studentListCache: {}, // classId -> array
    studentListLoading: false,
    studentListError: '',
    studentActiveAttempt: null, // { assignment, student, attempt, answers, clientSubmissionId, saveStatus, timerHandle, remainingSec }
    studentActiveResult: null,
    studentVerified: null // { student, assignmentId, accessCode, studentCode, usedAttempts, maxAttempts, canStartNew, myAttempts }
  };

  // ---------- Helpers ----------
  function vnNorm(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd').replace(/Đ/g, 'D')
      .toLowerCase()
      .replace(/[.,;:!?]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function toDatetimeLocalValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fromDatetimeLocalValue(val) {
    if (!val) return '';
    const d = new Date(val);
    return isNaN(d.getTime()) ? '' : d.toISOString();
  }

  function stripAnswersLocal(questions) {
    return (questions || []).map(q => {
      const copy = JSON.parse(JSON.stringify(q));
      delete copy.answer;
      delete copy.explanation;
      delete copy.expectedAnswer;
      delete copy.expected_answer;
      if (Array.isArray(copy.subItems)) {
        copy.subItems = copy.subItems.map(si => {
          const sc = { ...si };
          delete sc.answer;
          return sc;
        });
      }
      return copy;
    });
  }

  function statusBadge(status) {
    if (status === 'published') return '<span class="badge badge-success">Đang mở</span>';
    if (status === 'closed') return '<span class="badge badge-warning">Đã đóng</span>';
    return '<span class="badge badge-outline">Nháp</span>';
  }

  function showAnswersLabel(mode) {
    if (mode === 'never') return 'Không hiện đáp án';
    if (mode === 'after_close') return 'Hiện sau khi đóng/hết hạn';
    return 'Hiện ngay sau khi nộp';
  }

  function getAssignmentClassIds(assignmentId) {
    return (DB.assignmentClasses || [])
      .filter(ac => ac.assignmentId === assignmentId && !ac.deletedAt)
      .map(ac => ac.classId);
  }

  function getSubmittedAttemptCount(assignmentId) {
    return (DB.assignmentAttempts || []).filter(
      t => t.assignmentId === assignmentId && !t.deletedAt && (t.status === 'submitted' || t.status === 'late')
    ).length;
  }

  function saveStudentReceipt(receipt) {
    try {
      const list = getStudentReceipts();
      const idx = list.findIndex(r => r.attemptId === receipt.attemptId);
      if (idx >= 0) list[idx] = { ...list[idx], ...receipt };
      else list.unshift(receipt);
      localStorage.setItem(STU_RECEIPTS_KEY, JSON.stringify(list.slice(0, 60)));
    } catch (e) {}
  }

  function getStudentReceipts(assignmentId = null, classId = null) {
    try {
      const raw = localStorage.getItem(STU_RECEIPTS_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return list.filter(r => {
        if (assignmentId && r.assignmentId !== assignmentId) return false;
        if (classId && r.classId !== classId) return false;
        return true;
      });
    } catch (e) {
      return [];
    }
  }

  function saveLocalDraftAnswers(attemptId, answers) {
    try {
      localStorage.setItem(STU_DRAFT_PREFIX + attemptId, JSON.stringify({ answers, savedAt: new Date().toISOString() }));
    } catch (e) {}
  }

  function loadLocalDraftAnswers(attemptId) {
    try {
      const raw = localStorage.getItem(STU_DRAFT_PREFIX + attemptId);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function clearLocalDraftAnswers(attemptId) {
    try { localStorage.removeItem(STU_DRAFT_PREFIX + attemptId); } catch (e) {}
  }

  // ---------- Local grading fallback (chỉ dùng khi KHÔNG cấu hình Supabase) ----------
  function gradeSnapshotLocal(snapshot, answers, tfMode = 'full', tol = 0.01) {
    let autoScore = 0;
    let maxScore = 0;
    let hasEssay = false;
    const itemResults = [];

    for (const q of (snapshot || [])) {
      const pts = Math.max(0, Number(q.points ?? 1));
      maxScore += pts;
      const u = answers ? answers[q.id] : undefined;
      let isCorrect = false;
      let earned = 0;

      if (q.qType === 'single') {
        const uv = String(u || '').trim().toUpperCase();
        const cv = String(q.answer || '').trim().toUpperCase();
        isCorrect = Boolean(uv && uv === cv);
        if (isCorrect) earned = pts;
      } else if (q.qType === 'multiple') {
        const uArr = (Array.isArray(u) ? u : []).map(x => String(x).trim().toUpperCase()).filter(Boolean).sort();
        const cArr = (Array.isArray(q.answer) ? q.answer : (q.answer ? [q.answer] : []))
          .map(x => String(x).trim().toUpperCase()).filter(Boolean).sort();
        isCorrect = cArr.length > 0 && JSON.stringify(uArr) === JSON.stringify(cArr);
        if (isCorrect) earned = pts;
      } else if (q.qType === 'true_false') {
        const subs = Array.isArray(q.subItems) ? q.subItems : [];
        let right = 0;
        for (const si of subs) {
          const expected = (q.answer && typeof q.answer === 'object' && si.label in q.answer)
            ? Boolean(q.answer[si.label])
            : Boolean(si.answer);
          const uv = (u && typeof u === 'object' && typeof u[si.label] === 'boolean') ? u[si.label] : null;
          if (uv !== null && uv === expected) right++;
        }
        if (subs.length > 0) {
          if (tfMode === 'partial') {
            earned = Math.round((pts * right / subs.length) * 100) / 100;
            isCorrect = right === subs.length;
          } else {
            isCorrect = right === subs.length;
            if (isCorrect) earned = pts;
          }
        }
      } else if (q.qType === 'short_answer') {
        const uvRaw = String(u ?? '').trim();
        const uvNorm = vnNorm(uvRaw);
        const acc = Array.isArray(q.answer)
          ? q.answer
          : String(q.answer ?? '').split('|').map(x => x.trim()).filter(Boolean);
        if (uvRaw) {
          for (const a of acc) {
            if (vnNorm(a) && vnNorm(a) === uvNorm) { isCorrect = true; break; }
            const un = parseFloat(uvRaw.replace(',', '.'));
            const an = parseFloat(String(a).replace(',', '.'));
            if (!isNaN(un) && !isNaN(an) && String(a).trim().match(/^-?\d+([.,]\d+)?$/) && uvRaw.match(/^-?\d+([.,]\d+)?$/)) {
              if (Math.abs(un - an) <= Math.max(0, Number(tol ?? 0.01))) { isCorrect = true; break; }
            }
          }
        }
        if (isCorrect) earned = pts;
      } else if (q.qType === 'essay') {
        hasEssay = true;
        isCorrect = null;
        earned = 0;
      }

      autoScore += earned;
      itemResults.push({
        questionId: q.id,
        qType: q.qType,
        isCorrect,
        earned: Math.round(earned * 100) / 100,
        maxPoints: pts
      });
    }

    return {
      autoScore: Math.round(autoScore * 100) / 100,
      maxScore: Math.round(maxScore * 100) / 100,
      hasEssay,
      itemResults
    };
  }

  // ---------- Stop/Start Live Polling 5s ----------
  function stopStatsPolling() {
    if (ASSIGN_UI.statsTimer) {
      clearInterval(ASSIGN_UI.statsTimer);
      ASSIGN_UI.statsTimer = null;
    }
  }

  function startStatsPolling() {
    stopStatsPolling();
    if (!ASSIGN_UI.statsLiveEnabled || ASSIGN_UI.view !== 'stats' || !ASSIGN_UI.selectedAssignmentId) return;
    ASSIGN_UI.statsTimer = setInterval(() => {
      if (RUNTIME.role !== 'teacher' || RUNTIME.teacherTab !== 'assignments' || ASSIGN_UI.view !== 'stats') {
        stopStatsPolling();
        return;
      }
      fetchAssignmentStats(false);
    }, 5000);
  }

  // =========================================================================
  // PHẦN 1: GIAO DIỆN GIÁO VIÊN – QUẢN LÝ BÀI TẬP TRỰC TUYẾN
  // =========================================================================

  function renderTeacherAssignmentsView() {
    const container = document.getElementById('teacher-view-container');
    if (ASSIGN_UI.view === 'stats' && ASSIGN_UI.selectedAssignmentId) {
      renderAssignmentStatsView(container);
      return;
    }
    stopStatsPolling();
    ASSIGN_UI.view = 'list';

    const list = (DB.assignments || [])
      .filter(a => !a.deletedAt)
      .filter(a => {
        if (ASSIGN_UI.filterStatus !== 'all' && a.status !== ASSIGN_UI.filterStatus) return false;
        if (ASSIGN_UI.filterClassId !== 'ALL') {
          const cids = getAssignmentClassIds(a.id);
          if (!cids.includes(ASSIGN_UI.filterClassId)) return false;
        }
        return true;
      })
      .sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt));

    const cloudOk = isCloudConfigured();

    container.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">BÀI TẬP TRỰC TUYẾN</h1>
          <p class="text-sub" style="margin:0;">Giao bài tập trắc nghiệm, đúng/sai, trả lời ngắn &amp; tự luận. Điểm bài tập lưu <strong>riêng biệt</strong>, không tự cộng vào điểm vòng quay. Bài tập đính kèm cũ trong <em>Không gian học tập</em> vẫn giữ nguyên.</p>
        </div>
        <div class="flex gap-2 flex-wrap">
          <button class="btn btn-cyan" onclick="LuckyAssignmentsV2.openNewAssignmentWithFileImport()"><i data-lucide="file-up" style="width:16px;height:16px;"></i> Nạp đề từ file</button>
          <button class="btn btn-primary" onclick="LuckyAssignmentsV2.openEditorModal(null)"><i data-lucide="plus-circle" style="width:16px;height:16px;"></i> Tạo bài tập mới</button>
        </div>
      </div>

      ${!cloudOk ? `
        <div class="card mb-4" style="border-color:rgba(255,184,77,0.45);background:rgba(255,184,77,0.08);">
          <strong class="text-warning">Đang ở chế độ cục bộ (chưa kết nối Supabase):</strong>
          <span class="text-sub"> Bạn vẫn có thể soạn, giao bài và thử nghiệm trên máy này. Để học sinh trên điện thoại làm bài &amp; đồng bộ trực tiếp, hãy cấu hình <code>config.js</code> và chạy <code>supabase-migration-v2.sql</code>.</span>
        </div>
      ` : ''}

      <div class="card mb-4">
        <div class="flex gap-3 flex-wrap items-center justify-between">
          <div class="flex gap-2 flex-wrap">
            ${[['all', 'Tất cả'], ['published', 'Đang mở'], ['draft', 'Nháp'], ['closed', 'Đã đóng']].map(([id, lbl]) => `
              <button class="btn btn-sm ${ASSIGN_UI.filterStatus === id ? 'btn-cyan' : 'btn-outline'}" onclick="LuckyAssignmentsV2.setFilterStatus('${id}')">${lbl}</button>
            `).join('')}
          </div>
          <select class="select" style="width:auto;min-width:190px;" onchange="LuckyAssignmentsV2.setFilterClass(this.value)">
            <option value="ALL" ${ASSIGN_UI.filterClassId === 'ALL' ? 'selected' : ''}>Tất cả các lớp</option>
            ${DB.classes.map(c => `<option value="${escapeHtml(c.id)}" ${ASSIGN_UI.filterClassId === c.id ? 'selected' : ''}>Lớp ${escapeHtml(c.name)}</option>`).join('')}
          </select>
        </div>
      </div>

      ${list.length ? `
        <div style="display:grid;gap:14px;">
          ${list.map(a => {
            const cids = getAssignmentClassIds(a.id);
            const cnames = cids.map(cid => {
              const cls = DB.classes.find(c => c.id === cid);
              return cls ? 'Lớp ' + cls.name : cid;
            });
            const subCount = getSubmittedAttemptCount(a.id);
            const qCount = Array.isArray(a.questionsSnapshot) ? a.questionsSnapshot.length : 0;
            return `
              <div class="card">
                <div class="flex items-center justify-between flex-wrap gap-2 mb-2">
                  <div class="flex items-center gap-2 flex-wrap">
                    ${statusBadge(a.status)}
                    <span class="badge badge-purple">${escapeHtml(a.subject || 'Chung')}</span>
                    <span class="badge badge-primary">${qCount} câu · ${a.totalPoints || 0} điểm</span>
                    <span class="badge badge-outline">v${a.version || 1}</span>
                    ${a.accessCode ? '<span class="badge badge-cyan">Có mã bài tập</span>' : ''}
                    ${a.requireStudentCode ? '<span class="badge badge-warning">Yêu cầu mã HS</span>' : ''}
                  </div>
                  <span class="text-muted" style="font-size:12.5px;">Đã nộp: <strong class="text-main">${subCount}</strong> lượt</span>
                </div>

                <h3 style="margin:0 0 6px;font-size:18px;">${escapeHtml(a.title)}</h3>
                ${a.description ? `<p class="text-sub" style="margin:0 0 10px;font-size:14px;white-space:pre-line;">${escapeHtml(a.description)}</p>` : ''}

                <div class="text-sub flex gap-3 flex-wrap mb-3" style="font-size:13px;">
                  <span><strong>Lớp:</strong> ${cnames.length ? escapeHtml(cnames.join(', ')) : '<em class="text-warning">Chưa gán lớp</em>'}</span>
                  ${a.openAt ? `<span><strong>Mở:</strong> ${escapeHtml(formatDateTime(a.openAt))}</span>` : ''}
                  ${a.dueAt ? `<span class="text-warning"><strong>Hạn:</strong> ${escapeHtml(formatDateTime(a.dueAt))}${a.allowLate ? ' (cho nộp trễ)' : ' (chặn trễ)'}</span>` : ''}
                  <span><strong>Thời gian:</strong> ${a.timeLimitMin > 0 ? a.timeLimitMin + ' phút' : 'Không giới hạn'}</span>
                  <span><strong>Số lần:</strong> ${a.maxAttempts > 0 ? a.maxAttempts + ' lần' : 'Không giới hạn'}</span>
                  <span><strong>Đáp án:</strong> ${escapeHtml(showAnswersLabel(a.showAnswersMode))}</span>
                </div>

                <div class="flex gap-2 flex-wrap pt-2" style="border-top:1px solid var(--border);">
                  <button class="btn btn-sm btn-cyan" onclick="LuckyAssignmentsV2.openStats('${a.id}')"><i data-lucide="bar-chart-3" style="width:14px;height:14px;"></i> Thống kê trực tiếp</button>
                  <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.openEditorModal('${a.id}')"><i data-lucide="edit-3" style="width:14px;height:14px;"></i> Sửa</button>
                  ${a.status === 'draft'
                    ? `<button class="btn btn-sm btn-success" onclick="LuckyAssignmentsV2.changeStatus('${a.id}','published')">Giao bài ngay</button>`
                    : a.status === 'published'
                      ? `<button class="btn btn-sm btn-warning" onclick="LuckyAssignmentsV2.changeStatus('${a.id}','closed')">Đóng bài</button>`
                      : `<button class="btn btn-sm btn-success" onclick="LuckyAssignmentsV2.changeStatus('${a.id}','published')">Mở lại</button>`
                  }
                  <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.duplicateAssignment('${a.id}')">Nhân bản</button>
                  <button class="btn btn-sm btn-outline" style="color:var(--danger);" onclick="LuckyAssignmentsV2.deleteAssignment('${a.id}')">Xóa</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      ` : `
        <div class="empty-state">
          <i data-lucide="clipboard-pen-line" style="width:40px;height:40px;color:var(--text-muted);margin-bottom:10px;"></i>
          <h3 style="margin:0 0 6px;">Chưa có bài tập trực tuyến nào</h3>
          <p class="text-sub" style="margin:0 0 14px;">Nhấn <strong>Tạo bài tập mới</strong> để chọn câu hỏi từ ngân hàng hoặc soạn trực tiếp cho các lớp.</p>
          <button class="btn btn-primary" onclick="LuckyAssignmentsV2.openEditorModal(null)">Tạo bài tập đầu tiên</button>
        </div>
      `}
    `;
    refreshIcons();
  }

  function setFilterStatus(s) {
    ASSIGN_UI.filterStatus = s;
    renderTeacherAssignmentsView();
  }

  function setFilterClass(cid) {
    ASSIGN_UI.filterClassId = cid;
    renderTeacherAssignmentsView();
  }

  // ---------- Editor tạo / sửa bài tập ----------
  function openEditorModal(editId) {
    const existing = editId ? (DB.assignments || []).find(a => a.id === editId && !a.deletedAt) : null;
    const defaultClassIds = RUNTIME.selectedClassId ? [RUNTIME.selectedClassId] : (DB.classes[0] ? [DB.classes[0].id] : []);
    ASSIGN_UI.editorMode = existing ? 'edit' : 'new';
    ASSIGN_UI.editorDraft = existing ? {
      id: existing.id,
      title: existing.title,
      description: existing.description || '',
      subject: existing.subject || 'Chung',
      status: existing.status || 'draft',
      openAt: toDatetimeLocalValue(existing.openAt),
      dueAt: toDatetimeLocalValue(existing.dueAt),
      allowLate: existing.allowLate !== false,
      timeLimitMin: Number(existing.timeLimitMin || 0),
      maxAttempts: Number(existing.maxAttempts ?? 1),
      showAnswersMode: existing.showAnswersMode || 'after_submit',
      trueFalseMode: existing.trueFalseMode || DB.settings.trueFalseGradingMode || 'full',
      shortAnswerTolerance: Number(existing.shortAnswerTolerance ?? DB.settings.shortAnswerTolerance ?? 0.01),
      accessCode: existing.accessCode || '',
      requireStudentCode: Boolean(existing.requireStudentCode),
      classIds: getAssignmentClassIds(existing.id),
      questions: JSON.parse(JSON.stringify(existing.questionsSnapshot || [])),
      version: Number(existing.version || 1),
      hasSubmissions: getSubmittedAttemptCount(existing.id) > 0,
      originalQuestionSig: JSON.stringify(existing.questionsSnapshot || [])
    } : {
      id: uid('asg'),
      title: '',
      description: '',
      subject: 'Chung',
      status: 'draft',
      openAt: '',
      dueAt: '',
      allowLate: true,
      timeLimitMin: 15,
      maxAttempts: 1,
      showAnswersMode: 'after_submit',
      trueFalseMode: DB.settings.trueFalseGradingMode || 'full',
      shortAnswerTolerance: Number(DB.settings.shortAnswerTolerance ?? 0.01),
      accessCode: '',
      requireStudentCode: false,
      classIds: defaultClassIds,
      questions: [],
      version: 1,
      hasSubmissions: false,
      originalQuestionSig: '[]'
    };
    ASSIGN_UI.editorBankSearch = '';
    ASSIGN_UI.editorBankType = '';
    renderEditorModal();
  }

  function renderEditorModal() {
    const d = ASSIGN_UI.editorDraft;
    if (!d) return;
    const totalPts = d.questions.reduce((s, q) => s + Math.max(0, Number(q.points ?? 1)), 0);

    const bankList = (DB.questions || []).filter(q => {
      if (q.deletedAt) return false;
      if (ASSIGN_UI.editorBankType && q.qType !== ASSIGN_UI.editorBankType) return false;
      if (ASSIGN_UI.editorBankSearch) {
        const kw = vnNorm(ASSIGN_UI.editorBankSearch);
        if (!vnNorm((q.content || '') + ' ' + (q.subject || '') + ' ' + (q.chapter || '')).includes(kw)) return false;
      }
      return true;
    });

    const selectedIds = new Set(d.questions.map(q => q.id));

    openDynamicModal(`
      <div style="max-height:80vh;overflow-y:auto;padding-right:4px;">
        <h3 style="margin:0 0 6px;">${ASSIGN_UI.editorMode === 'edit' ? 'Chỉnh sửa bài tập trực tuyến' : 'Tạo bài tập trực tuyến mới'}</h3>
        ${d.hasSubmissions ? `
          <div class="mb-3" style="padding:10px 12px;border-radius:10px;background:rgba(255,184,77,0.12);border:1px solid rgba(255,184,77,0.4);font-size:13px;color:#FFE2A8;">
            <strong>Lưu ý bảo toàn bài đã nộp:</strong> Bài tập này đã có học sinh nộp bài. Khi bạn thay đổi câu hỏi, hệ thống sẽ tạo bản chụp phiên bản mới (<strong>v${d.version + 1}</strong>) — tất cả bài đã nộp trước đó vẫn giữ nguyên đề cũ &amp; điểm số gốc.
          </div>
        ` : ''}

        <div class="grid grid-2" style="gap:12px;">
          <div class="form-group">
            <label class="form-label">Tiêu đề bài tập *</label>
            <input id="ae-title" class="input" value="${escapeHtml(d.title)}" oninput="LuckyAssignmentsV2.updateDraft('title',this.value)" placeholder="VD: Kiểm tra 15 phút – Chương 1" />
          </div>
          <div class="form-group">
            <label class="form-label">Môn học</label>
            <input id="ae-subject" class="input" value="${escapeHtml(d.subject)}" oninput="LuckyAssignmentsV2.updateDraft('subject',this.value)" placeholder="VD: Tin học, Toán..." />
          </div>
        </div>

        <div class="form-group">
          <label class="form-label">Hướng dẫn làm bài</label>
          <textarea class="textarea" style="min-height:60px;" oninput="LuckyAssignmentsV2.updateDraft('description',this.value)" placeholder="Ghi chú ngắn cho học sinh...">${escapeHtml(d.description)}</textarea>
        </div>

        <div class="form-group">
          <label class="form-label">Chọn lớp áp dụng (1 hoặc nhiều lớp) *</label>
          <div class="flex gap-2 flex-wrap">
            ${DB.classes.length ? DB.classes.map(c => {
              const checked = d.classIds.includes(c.id);
              return `
                <label class="badge ${checked ? 'badge-cyan' : 'badge-outline'}" style="cursor:pointer;padding:7px 12px;font-size:13px;">
                  <input type="checkbox" ${checked ? 'checked' : ''} onchange="LuckyAssignmentsV2.toggleDraftClass('${c.id}', this.checked)" style="margin-right:5px;" />
                  Lớp ${escapeHtml(c.name)}
                </label>
              `;
            }).join('') : '<span class="text-warning">Chưa có lớp học nào. Hãy tạo lớp trước.</span>'}
          </div>
        </div>

        <div class="grid grid-3" style="gap:10px;">
          <div class="form-group">
            <label class="form-label">Thời điểm mở</label>
            <input type="datetime-local" class="input" value="${escapeHtml(d.openAt)}" onchange="LuckyAssignmentsV2.updateDraft('openAt',this.value)" />
          </div>
          <div class="form-group">
            <label class="form-label">Hạn nộp</label>
            <input type="datetime-local" class="input" value="${escapeHtml(d.dueAt)}" onchange="LuckyAssignmentsV2.updateDraft('dueAt',this.value)" />
          </div>
          <div class="form-group">
            <label class="form-label">Thời gian làm (phút, 0=tắt)</label>
            <input type="number" min="0" max="300" class="input" value="${d.timeLimitMin}" oninput="LuckyAssignmentsV2.updateDraft('timeLimitMin',Number(this.value||0))" />
          </div>
        </div>

        <div class="grid grid-3" style="gap:10px;">
          <div class="form-group">
            <label class="form-label">Số lần làm (0 = không GH)</label>
            <input type="number" min="0" max="50" class="input" value="${d.maxAttempts}" oninput="LuckyAssignmentsV2.updateDraft('maxAttempts',Number(this.value||0))" />
          </div>
          <div class="form-group">
            <label class="form-label">Hiển thị đáp án cho HS</label>
            <select class="select" onchange="LuckyAssignmentsV2.updateDraft('showAnswersMode',this.value)">
              <option value="after_submit" ${d.showAnswersMode === 'after_submit' ? 'selected' : ''}>Ngay sau khi nộp</option>
              <option value="after_close" ${d.showAnswersMode === 'after_close' ? 'selected' : ''}>Sau khi đóng / hết hạn</option>
              <option value="never" ${d.showAnswersMode === 'never' ? 'selected' : ''}>Không cho xem đáp án</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label">Chấm Đúng/Sai nhiều ý</label>
            <select class="select" onchange="LuckyAssignmentsV2.updateDraft('trueFalseMode',this.value)">
              <option value="full" ${d.trueFalseMode === 'full' ? 'selected' : ''}>Đúng toàn bộ các ý</option>
              <option value="partial" ${d.trueFalseMode === 'partial' ? 'selected' : ''}>Chia điểm theo số ý đúng</option>
            </select>
          </div>
        </div>

        <div class="grid grid-3" style="gap:10px;align-items:end;">
          <div class="form-group">
            <label class="form-label">Mã bài tập (tùy chọn chống làm hộ)</label>
            <input class="input" value="${escapeHtml(d.accessCode)}" oninput="LuckyAssignmentsV2.updateDraft('accessCode',this.value)" placeholder="Để trống nếu không dùng" />
          </div>
          <div class="form-group">
            <label class="flex items-center gap-2" style="cursor:pointer;">
              <input type="checkbox" ${d.requireStudentCode ? 'checked' : ''} onchange="LuckyAssignmentsV2.updateDraft('requireStudentCode',this.checked)" />
              <span>Yêu cầu nhập mã học sinh</span>
            </label>
          </div>
          <div class="form-group">
            <label class="flex items-center gap-2" style="cursor:pointer;">
              <input type="checkbox" ${d.allowLate ? 'checked' : ''} onchange="LuckyAssignmentsV2.updateDraft('allowLate',this.checked)" />
              <span>Cho phép nộp trễ (gắn nhãn Trễ)</span>
            </label>
          </div>
        </div>

        <!-- DANH SÁCH CÂU HỎI ĐÃ CHỌN -->
        <div class="card mb-3" style="background:rgba(8,15,31,0.55);padding:14px;">
          <div class="flex items-center justify-between flex-wrap gap-2 mb-2">
            <strong>Danh sách câu hỏi trong đề (${d.questions.length} câu · ${Math.round(totalPts * 100) / 100} điểm)</strong>
            <div class="flex gap-2 flex-wrap">
              <button class="btn btn-sm btn-success" onclick="LuckyAssignmentsV2.openFileImportModal()"><i data-lucide="file-up" style="width:14px;height:14px;"></i> Nạp từ file</button>
              <button class="btn btn-sm btn-cyan" onclick="LuckyAssignmentsV2.addInlineQuestion('single')">+ Trắc nghiệm</button>
              <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.addInlineQuestion('true_false')">+ Đúng/Sai</button>
              <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.addInlineQuestion('short_answer')">+ Trả lời ngắn</button>
              <button class="btn btn-sm btn-purple" onclick="LuckyAssignmentsV2.addInlineQuestion('essay')">+ Tự luận</button>
            </div>
          </div>

          ${d.questions.length ? `
            <div style="display:grid;gap:8px;">
              ${d.questions.map((q, idx) => `
                <div style="padding:10px 12px;border-radius:10px;border:1px solid var(--border);background:rgba(23,38,65,0.65);">
                  <div class="flex items-center justify-between flex-wrap gap-2">
                    <div class="flex items-center gap-2 flex-wrap">
                      <strong class="text-cyan">Câu ${idx + 1}</strong>
                      <span class="badge ${q.qType === 'essay' ? 'badge-purple' : 'badge-primary'}">${escapeHtml(qTypeLabel(q.qType))}</span>
                      ${q.qType === 'essay' ? '<span class="badge badge-warning">GV chấm tay</span>' : '<span class="badge badge-success">Tự động chấm</span>'}
                    </div>
                    <div class="flex items-center gap-2">
                      <label style="font-size:12.5px;">Điểm:
                        <input type="number" min="0.25" step="0.25" value="${q.points ?? 1}" style="width:64px;padding:4px 6px;" class="input" oninput="LuckyAssignmentsV2.updateDraftQuestionPoints(${idx}, this.value)" />
                      </label>
                      <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.editInlineQuestion(${idx})">Sửa</button>
                      <button class="btn btn-sm btn-outline" style="color:var(--danger);" onclick="LuckyAssignmentsV2.removeDraftQuestion(${idx})">Gỡ</button>
                    </div>
                  </div>
                  <div style="margin-top:6px;font-size:13.5px;">${escapeHtml(q.content || '(Chưa nhập nội dung)')}</div>
                </div>
              `).join('')}
            </div>
          ` : '<p class="text-muted" style="margin:6px 0 0;font-size:13px;">Chưa có câu hỏi nào. Bạn có thể bấm <strong>Nạp từ file</strong> (Word/PDF/Excel/PPTX/TXT/Ảnh), chọn từ ngân hàng bên dưới hoặc bấm các nút "+ ..." để soạn thủ công.</p>'}
        </div>

        <!-- CHỌN TỪ NGÂN HÀNG CÂU HỎI -->
        <div class="card mb-3" style="background:rgba(8,15,31,0.55);padding:14px;">
          <div class="flex items-center justify-between flex-wrap gap-2 mb-2">
            <strong>Thêm từ Ngân hàng câu hỏi</strong>
            <div class="flex gap-2 flex-wrap">
              <input class="input" style="width:180px;padding:6px 10px;" placeholder="Tìm nội dung..." value="${escapeHtml(ASSIGN_UI.editorBankSearch)}" oninput="LuckyAssignmentsV2.filterBankPicker(this.value, null)" />
              <select class="select" style="width:auto;padding:6px 10px;" onchange="LuckyAssignmentsV2.filterBankPicker(null, this.value)">
                <option value="">Tất cả loại</option>
                ${['single', 'multiple', 'true_false', 'short_answer', 'essay', 'matching', 'ordering', 'fill_blank'].map(t => `<option value="${t}" ${ASSIGN_UI.editorBankType === t ? 'selected' : ''}>${escapeHtml(qTypeLabel(t))}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="text-muted mb-2" style="font-size:12px;">
            Hỗ trợ giao trực tuyến: Trắc nghiệm (1 hoặc nhiều đáp án), Đúng/Sai, Trả lời ngắn (tự chấm) và Tự luận (GV chấm). Các dạng <strong>Nối cột, Sắp xếp, Điền khuyết</strong> sẽ được chặn rõ ràng để tránh chấm sai.
          </div>
          <div style="max-height:200px;overflow-y:auto;display:grid;gap:6px;">
            ${bankList.length ? bankList.map(q => {
              const isBlocked = BLOCKED_TYPES.includes(q.qType) || !SUPPORTED_ALL_TYPES.includes(q.qType);
              const already = selectedIds.has(q.id);
              return `
                <div class="flex items-center justify-between gap-2" style="padding:8px 10px;border:1px solid var(--border);border-radius:9px;opacity:${isBlocked ? '0.6' : '1'};">
                  <div style="min-width:0;flex:1;">
                    <div class="flex gap-1 flex-wrap mb-1">
                      <span class="badge ${isBlocked ? 'badge-danger' : 'badge-outline'}" style="font-size:11px;">${escapeHtml(qTypeLabel(q.qType))}</span>
                      ${isBlocked ? '<span class="badge badge-danger" style="font-size:11px;">Không hỗ trợ trực tuyến</span>' : ''}
                    </div>
                    <div style="font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(q.content)}</div>
                  </div>
                  <button class="btn btn-sm ${already ? 'btn-outline' : isBlocked ? 'btn-outline' : 'btn-primary'}"
                    ${isBlocked ? 'disabled title="Dạng câu hỏi này chưa hỗ trợ làm trực tuyến"' : ''}
                    onclick="LuckyAssignmentsV2.addQuestionFromBank('${q.id}')">
                    ${isBlocked ? 'Bị chặn' : already ? 'Đã thêm' : '+ Thêm'}
                  </button>
                </div>
              `;
            }).join('') : '<div class="text-muted" style="font-size:13px;">Không có câu hỏi phù hợp.</div>'}
          </div>
        </div>
      </div>

      <div class="flex gap-2 flex-wrap pt-3" style="justify-content:flex-end;border-top:1px solid var(--border);">
        <button class="btn btn-outline" onclick="closeDynamicModal()">Hủy</button>
        <button class="btn btn-outline" onclick="LuckyAssignmentsV2.saveEditor('draft')">Lưu nháp</button>
        <button class="btn btn-primary" onclick="LuckyAssignmentsV2.saveEditor('published')">Lưu &amp; Giao bài</button>
      </div>
    `, 'modal-lg');
  }

  function updateDraft(field, val) {
    if (ASSIGN_UI.editorDraft) ASSIGN_UI.editorDraft[field] = val;
  }

  function toggleDraftClass(classId, checked) {
    const d = ASSIGN_UI.editorDraft;
    if (!d) return;
    if (checked && !d.classIds.includes(classId)) d.classIds.push(classId);
    if (!checked) d.classIds = d.classIds.filter(x => x !== classId);
    renderEditorModal();
  }

  let bankSearchTimer = null;
  function filterBankPicker(search, qType) {
    if (search !== null) ASSIGN_UI.editorBankSearch = search;
    if (qType !== null) ASSIGN_UI.editorBankType = qType;
    clearTimeout(bankSearchTimer);
    bankSearchTimer = setTimeout(() => renderEditorModal(), search !== null ? 250 : 0);
  }

  // ---------- Nạp câu hỏi từ file / dán văn bản vào bài tập trực tuyến ----------
  const FILE_IMPORT_STATE = {
    parsed: [],
    selectedMap: {}, // idx -> bool
    unmatchedAnswers: 0,
    defaultPoints: 1,
    alsoSaveToBank: true,
    busy: false,
    error: ''
  };

  function openNewAssignmentWithFileImport() {
    openEditorModal(null);
    openFileImportModal();
  }

  function normalizeImportedQuestion(raw, pts) {
    const q = JSON.parse(JSON.stringify(raw || {}));
    q.id = uid('aq');
    q.points = Math.max(0.25, Number(pts || 1));
    q.content = String(q.content || '').trim();
    q.options = Array.isArray(q.options) ? q.options : [];
    q.subItems = Array.isArray(q.subItems) ? q.subItems : [];
    q.explanation = String(q.explanation || '');

    if (q.qType === 'single') {
      if (Array.isArray(q.answer)) q.answer = String(q.answer[0] || '').trim().toUpperCase();
      else if (q.answer !== null && q.answer !== undefined) q.answer = String(q.answer).trim().toUpperCase();
    } else if (q.qType === 'multiple') {
      if (Array.isArray(q.answer)) q.answer = q.answer.map(x => String(x).trim().toUpperCase()).filter(Boolean);
      else if (typeof q.answer === 'string' && q.answer.trim()) {
        q.answer = q.answer.split(/[,;|/\s]+/).map(x => x.trim().toUpperCase()).filter(Boolean);
      } else q.answer = [];
    } else if (q.qType === 'true_false') {
      const map = {};
      if (q.answer && typeof q.answer === 'object' && !Array.isArray(q.answer)) {
        Object.entries(q.answer).forEach(([k, v]) => { map[k] = Boolean(v); });
      }
      q.subItems = q.subItems.map((si, i) => {
        const lbl = si.label || String.fromCharCode(97 + i);
        const val = (lbl in map) ? map[lbl] : Boolean(si.answer);
        map[lbl] = val;
        return { label: lbl, text: String(si.text || ''), answer: val };
      });
      q.answer = map;
    } else if (q.qType === 'short_answer') {
      if (Array.isArray(q.answer)) q.answer = q.answer.map(x => String(x).trim()).filter(Boolean);
      else if (q.answer !== null && q.answer !== undefined && String(q.answer).trim() !== '') {
        q.answer = String(q.answer).split('|').map(x => x.trim()).filter(Boolean);
      } else q.answer = [];
    } else if (q.qType === 'essay') {
      q.answer = typeof q.answer === 'string' ? q.answer : '';
    }
    return q;
  }

  function isMissingAutoAnswer(q) {
    if (!SUPPORTED_AUTO_TYPES.includes(q.qType)) return false;
    return q.answer === null || q.answer === undefined || q.answer === '' ||
      (Array.isArray(q.answer) && q.answer.length === 0) ||
      (q.qType === 'true_false' && (!q.subItems || !q.subItems.length));
  }

  function openFileImportModal() {
    if (!ASSIGN_UI.editorDraft) openEditorModal(null);
    FILE_IMPORT_STATE.parsed = [];
    FILE_IMPORT_STATE.selectedMap = {};
    FILE_IMPORT_STATE.unmatchedAnswers = 0;
    FILE_IMPORT_STATE.error = '';
    FILE_IMPORT_STATE.busy = false;
    renderFileImportModal();
  }

  function renderFileImportModal() {
    const d = ASSIGN_UI.editorDraft;
    const hasParsed = FILE_IMPORT_STATE.parsed.length > 0;
    const total = FILE_IMPORT_STATE.parsed.length;
    const blockedCount = FILE_IMPORT_STATE.parsed.filter(q => !SUPPORTED_ALL_TYPES.includes(q.qType)).length;
    const missingAnsCount = FILE_IMPORT_STATE.parsed.filter(q => SUPPORTED_ALL_TYPES.includes(q.qType) && isMissingAutoAnswer(q)).length;
    const checkedCount = FILE_IMPORT_STATE.parsed.filter((q, i) => FILE_IMPORT_STATE.selectedMap[i] && SUPPORTED_ALL_TYPES.includes(q.qType)).length;

    openDynamicModal(`
      <div style="max-height:80vh;overflow-y:auto;padding-right:4px;">
        <h3 style="margin:0 0 6px;">Nạp đề bài tập trực tuyến từ file</h3>
        <p class="text-sub" style="margin:0 0 14px;font-size:13.5px;">
          Tái sử dụng bộ máy <strong>LUCKY AI 2.0</strong> để tự bóc tách câu hỏi &amp; ghép đáp án từ <strong>Word (.docx), PDF, Excel (.xlsx/.xls), PowerPoint (.pptx), CSV, TXT hoặc Ảnh</strong>.
        </p>

        ${!hasParsed ? `
          <div class="grid grid-2 mb-3" style="gap:12px;">
            <div class="form-group">
              <label class="form-label">File đề bài (1 hoặc nhiều file)</label>
              <input id="ae-imp-qfiles" type="file" class="input" multiple accept=".docx,.doc,.pdf,.xlsx,.xls,.pptx,.csv,.txt,.png,.jpg,.jpeg,.webp" />
            </div>
            <div class="form-group">
              <label class="form-label">File đáp án rời (tùy chọn)</label>
              <input id="ae-imp-afiles" type="file" class="input" multiple accept=".docx,.doc,.pdf,.xlsx,.xls,.csv,.txt,.png,.jpg,.jpeg,.webp" />
            </div>
          </div>

          <div class="grid grid-2 mb-3" style="gap:12px;">
            <div class="form-group">
              <label class="form-label">Hoặc dán trực tiếp nội dung câu hỏi</label>
              <textarea id="ae-imp-qtext" class="textarea" style="min-height:110px;" placeholder="Ví dụ:&#10;Câu 1. Thủ đô của Việt Nam là?&#10;A. TP.HCM  B. Hà Nội  C. Đà Nẵng  D. Huế&#10;Đáp án: B"></textarea>
            </div>
            <div class="form-group">
              <label class="form-label">Dán đáp án rời (nếu có)</label>
              <textarea id="ae-imp-atext" class="textarea" style="min-height:110px;" placeholder="Ví dụ:&#10;1B 2C 3A 4D"></textarea>
            </div>
          </div>

          <div class="grid grid-2 mb-3" style="gap:12px;align-items:center;">
            <div class="form-group" style="margin:0;">
              <label class="form-label">Điểm mặc định mỗi câu</label>
              <input id="ae-imp-pts" type="number" min="0.25" step="0.25" class="input" value="${FILE_IMPORT_STATE.defaultPoints}" oninput="LuckyAssignmentsV2.setImportDefaultPoints(this.value)" />
            </div>
            <label class="flex items-center gap-2" style="cursor:pointer;margin-top:20px;">
              <input type="checkbox" ${FILE_IMPORT_STATE.alsoSaveToBank ? 'checked' : ''} onchange="LuckyAssignmentsV2.setImportSaveToBank(this.checked)" />
              <span style="font-size:13.5px;">Đồng thời lưu câu hợp lệ vào Ngân hàng câu hỏi</span>
            </label>
          </div>

          ${FILE_IMPORT_STATE.error ? `
            <div class="mb-3" style="padding:10px 12px;border-radius:10px;background:rgba(255,100,124,0.12);border:1px solid rgba(255,100,124,0.4);color:#FFB8C3;font-size:13.5px;">${escapeHtml(FILE_IMPORT_STATE.error)}</div>
          ` : ''}

          <div class="flex gap-2" style="justify-content:flex-end;">
            <button class="btn btn-outline" onclick="LuckyAssignmentsV2.renderEditorModal()">Quay lại bài tập</button>
            <button class="btn btn-cyan" id="ae-imp-run-btn" ${FILE_IMPORT_STATE.busy ? 'disabled' : ''} onclick="LuckyAssignmentsV2.runFileImportAnalysis()">
              <i data-lucide="scan-text" style="width:16px;height:16px;"></i> ${FILE_IMPORT_STATE.busy ? 'Đang phân tích file...' : 'Phân tích &amp; Xem trước'}
            </button>
          </div>
        ` : `
          <div class="flex gap-2 flex-wrap mb-3">
            <span class="badge badge-primary">Tổng bóc tách: ${total}</span>
            <span class="badge badge-success">Sẽ đưa vào đề: ${checkedCount}</span>
            ${missingAnsCount > 0 ? `<span class="badge badge-warning">Thiếu đáp án: ${missingAnsCount}</span>` : ''}
            ${blockedCount > 0 ? `<span class="badge badge-danger">Bị chặn (không hỗ trợ trực tuyến): ${blockedCount}</span>` : ''}
            ${FILE_IMPORT_STATE.unmatchedAnswers > 0 ? `<span class="badge badge-warning">Đáp án chưa ghép: ${FILE_IMPORT_STATE.unmatchedAnswers}</span>` : ''}
          </div>

          <div class="grid grid-2 mb-3" style="gap:10px;align-items:center;">
            <div class="form-group" style="margin:0;">
              <label class="form-label">Điểm mỗi câu (áp dụng khi đưa vào đề)</label>
              <input type="number" min="0.25" step="0.25" class="input" value="${FILE_IMPORT_STATE.defaultPoints}" oninput="LuckyAssignmentsV2.setImportDefaultPoints(this.value)" />
            </div>
            <label class="flex items-center gap-2" style="cursor:pointer;margin-top:18px;">
              <input type="checkbox" ${FILE_IMPORT_STATE.alsoSaveToBank ? 'checked' : ''} onchange="LuckyAssignmentsV2.setImportSaveToBank(this.checked)" />
              <span style="font-size:13px;">Đồng thời lưu vào Ngân hàng câu hỏi</span>
            </label>
          </div>

          <div style="display:grid;gap:8px;max-height:360px;overflow-y:auto;" class="mb-3">
            ${FILE_IMPORT_STATE.parsed.map((q, i) => {
              const supported = SUPPORTED_ALL_TYPES.includes(q.qType);
              const missing = supported && isMissingAutoAnswer(q);
              const checked = Boolean(supported && FILE_IMPORT_STATE.selectedMap[i]);
              return `
                <div style="padding:10px 12px;border-radius:10px;border:1px solid ${!supported ? 'rgba(255,100,124,0.35)' : missing ? 'rgba(255,184,77,0.45)' : 'var(--border)'};background:rgba(8,15,31,0.6);opacity:${supported ? '1' : '0.65'};">
                  <div class="flex items-start gap-2">
                    <input type="checkbox" style="margin-top:4px;width:16px;height:16px;" ${checked ? 'checked' : ''} ${supported ? '' : 'disabled'} onchange="LuckyAssignmentsV2.toggleImportItem(${i}, this.checked)" />
                    <div style="min-width:0;flex:1;">
                      <div class="flex items-center gap-2 flex-wrap mb-1">
                        <strong class="text-cyan">Câu ${i + 1}</strong>
                        <span class="badge ${supported ? 'badge-primary' : 'badge-danger'}" style="font-size:11px;">${escapeHtml(qTypeLabel(q.qType))}</span>
                        ${!supported ? '<span class="badge badge-danger" style="font-size:11px;">Bị chặn – chưa hỗ trợ trực tuyến</span>' : ''}
                        ${missing ? '<span class="badge badge-warning" style="font-size:11px;">Thiếu đáp án (cần bổ sung sau)</span>' : (q.qType === 'essay' ? '<span class="badge badge-purple" style="font-size:11px;">GV chấm tay</span>' : '<span class="badge badge-success" style="font-size:11px;">Đáp án: ' + escapeHtml(formatAnswerDisplay(q)) + '</span>')}
                      </div>
                      <div style="font-size:13.5px;white-space:pre-line;">${escapeHtml(q.content)}</div>
                      ${(q.qType === 'single' || q.qType === 'multiple') && q.options.length ? `
                        <div class="text-muted mt-1" style="font-size:12px;">${q.options.map((o, oi) => `${String.fromCharCode(65 + oi)}. ${escapeHtml(o)}`).join(' · ')}</div>
                      ` : ''}
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>

          <div class="flex gap-2 flex-wrap" style="justify-content:space-between;">
            <button class="btn btn-outline" onclick="LuckyAssignmentsV2.openFileImportModal()">Chọn file khác</button>
            <div class="flex gap-2 flex-wrap">
              <button class="btn btn-outline" onclick="LuckyAssignmentsV2.renderEditorModal()">Hủy</button>
              <button class="btn btn-success" ${checkedCount === 0 ? 'disabled' : ''} onclick="LuckyAssignmentsV2.commitImportedQuestions()">Đưa ${checkedCount} câu vào bài tập</button>
            </div>
          </div>
        `}
      </div>
    `, 'modal-lg');
  }

  function setImportDefaultPoints(val) {
    FILE_IMPORT_STATE.defaultPoints = Math.max(0.25, Number(val || 1));
  }

  function setImportSaveToBank(checked) {
    FILE_IMPORT_STATE.alsoSaveToBank = Boolean(checked);
  }

  function toggleImportItem(idx, checked) {
    FILE_IMPORT_STATE.selectedMap[idx] = Boolean(checked);
    renderFileImportModal();
  }

  async function runFileImportAnalysis() {
    const qFiles = [...(document.getElementById('ae-imp-qfiles')?.files || [])];
    const aFiles = [...(document.getElementById('ae-imp-afiles')?.files || [])];
    const qText = (document.getElementById('ae-imp-qtext')?.value || '').trim();
    const aText = (document.getElementById('ae-imp-atext')?.value || '').trim();

    if (!qFiles.length && !qText) {
      FILE_IMPORT_STATE.error = 'Vui lòng chọn ít nhất 1 file đề bài hoặc dán nội dung câu hỏi.';
      renderFileImportModal();
      return;
    }
    if (!global.LuckyAIEngine || typeof global.LuckyAIEngine.analyzeDocumentsHybrid !== 'function') {
      FILE_IMPORT_STATE.error = 'Chưa tải được bộ máy phân tích lucky-ai-engine.js.';
      renderFileImportModal();
      return;
    }

    FILE_IMPORT_STATE.busy = true;
    FILE_IMPORT_STATE.error = '';
    const btn = document.getElementById('ae-imp-run-btn');
    if (btn) { btn.disabled = true; btn.textContent = 'Đang phân tích file...'; }

    try {
      const d = ASSIGN_UI.editorDraft;
      const res = await LuckyAIEngine.analyzeDocumentsHybrid({
        questionFiles: qFiles,
        answerFiles: aFiles,
        pastedText: qText,
        pastedAnswerText: aText,
        subject: (d && d.subject) || 'Chung',
        aiProxyUrl: DB.settings.aiProxyUrl || '',
        aiProvider: DB.settings.aiProvider || 'auto',
        aiModelFast: DB.settings.aiModelFast || '',
        aiModelStrong: DB.settings.aiModelStrong || DB.settings.aiModelName || '',
        aiModelVision: DB.settings.aiModelVision || '',
        teacherToken: RUNTIME.teacherToken || '',
        onStageProgress: () => {}
      });

      const parsed = Array.isArray(res.questions) ? res.questions : [];
      if (!parsed.length) {
        FILE_IMPORT_STATE.error = 'Không tìm thấy câu hỏi nào trong file/văn bản vừa nạp. Hãy kiểm tra lại định dạng (ví dụ: Câu 1., A., B., C., D.).';
        FILE_IMPORT_STATE.busy = false;
        renderFileImportModal();
        return;
      }

      FILE_IMPORT_STATE.parsed = parsed.map(q => normalizeImportedQuestion(q, FILE_IMPORT_STATE.defaultPoints));
      FILE_IMPORT_STATE.selectedMap = {};
      FILE_IMPORT_STATE.parsed.forEach((q, idx) => {
        if (SUPPORTED_ALL_TYPES.includes(q.qType)) FILE_IMPORT_STATE.selectedMap[idx] = true;
      });
      FILE_IMPORT_STATE.unmatchedAnswers = Array.isArray(res.unmatchedAnswers) ? res.unmatchedAnswers.length : 0;
      FILE_IMPORT_STATE.busy = false;

      // Gợi ý tiêu đề bài tập nếu giáo viên chưa nhập
      if (d && !d.title.trim() && qFiles[0]) {
        d.title = qFiles[0].name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
      }
      renderFileImportModal();
    } catch (err) {
      FILE_IMPORT_STATE.busy = false;
      FILE_IMPORT_STATE.error = 'Lỗi đọc/phân tích file: ' + (err.message || err);
      renderFileImportModal();
    }
  }

  async function commitImportedQuestions() {
    const d = ASSIGN_UI.editorDraft;
    if (!d) return;
    const pts = Math.max(0.25, Number(FILE_IMPORT_STATE.defaultPoints || 1));
    const chosen = [];
    const nowIso = new Date().toISOString();

    FILE_IMPORT_STATE.parsed.forEach((q, i) => {
      if (!FILE_IMPORT_STATE.selectedMap[i] || !SUPPORTED_ALL_TYPES.includes(q.qType)) return;
      const item = normalizeImportedQuestion(q, pts);
      item.deckName = d.title || 'Bài tập trực tuyến';
      item.subject = d.subject || 'Chung';
      item.classId = d.classIds.length === 1 ? d.classIds[0] : '';
      item.confirmed = !isMissingAutoAnswer(item);
      item.confidence = item.confirmed ? 'confirmed' : 'missing_answer';
      item.editedByTeacher = false;
      item.updatedAt = nowIso;
      chosen.push(item);
    });

    if (!chosen.length) {
      showToast('Chưa chọn câu hỏi hợp lệ nào để đưa vào đề.', 'warning');
      return;
    }

    d.questions.push(...chosen);
    if (FILE_IMPORT_STATE.alsoSaveToBank) {
      const bankCopies = chosen.map(q => ({ ...JSON.parse(JSON.stringify(q)), id: uid('q') }));
      DB.questions.push(...bankCopies);
      await saveDB(true);
    }

    const missing = chosen.filter(q => isMissingAutoAnswer(q)).length;
    FILE_IMPORT_STATE.parsed = [];
    FILE_IMPORT_STATE.selectedMap = {};
    renderEditorModal();
    showToast(
      missing > 0
        ? `Đã thêm ${chosen.length} câu từ file! Lưu ý: có ${missing} câu thiếu đáp án, hãy bấm "Sửa" để bổ sung trước khi giao.`
        : `Đã nạp thành công ${chosen.length} câu hỏi từ file vào bài tập!`,
      missing > 0 ? 'warning' : 'success',
      5000
    );
  }

  function addQuestionFromBank(qid) {
    const d = ASSIGN_UI.editorDraft;
    const q = (DB.questions || []).find(x => x.id === qid);
    if (!d || !q) return;
    if (BLOCKED_TYPES.includes(q.qType) || !SUPPORTED_ALL_TYPES.includes(q.qType)) {
      showToast(`Không thể thêm dạng "${qTypeLabel(q.qType)}" vào bài tập trực tuyến.`, 'warning');
      return;
    }
    if (d.questions.some(x => x.id === q.id)) return showToast('Câu hỏi này đã có trong đề.', 'info');
    if (SUPPORTED_AUTO_TYPES.includes(q.qType) && (q.answer === null || q.answer === undefined || q.answer === '')) {
      showToast('Câu hỏi này chưa có đáp án trong ngân hàng! Hãy bấm "Sửa" để bổ sung đáp án trước khi giao.', 'warning', 4500);
    }
    const snap = JSON.parse(JSON.stringify(q));
    snap.points = 1;
    d.questions.push(snap);
    renderEditorModal();
  }

  function addInlineQuestion(qType) {
    const d = ASSIGN_UI.editorDraft;
    if (!d) return;
    const newQ = {
      id: uid('aq'),
      qType,
      content: '',
      options: (qType === 'single' || qType === 'multiple') ? ['', '', '', ''] : [],
      subItems: qType === 'true_false'
        ? ['a', 'b', 'c', 'd'].map(l => ({ label: l, text: '', answer: true }))
        : [],
      answer: qType === 'single' ? 'A' : (qType === 'multiple' ? [] : (qType === 'true_false' ? { a: true, b: true, c: true, d: true } : '')),
      explanation: '',
      points: 1
    };
    d.questions.push(newQ);
    editInlineQuestion(d.questions.length - 1);
  }

  function editInlineQuestion(idx) {
    const d = ASSIGN_UI.editorDraft;
    const q = d && d.questions[idx];
    if (!q) return;

    let extra = '';
    if (q.qType === 'single' || q.qType === 'multiple') {
      const opts = q.options && q.options.length ? q.options : ['', '', '', ''];
      q.options = opts;
      const ansArr = Array.isArray(q.answer) ? q.answer : (q.answer ? [q.answer] : []);
      extra = opts.map((opt, i) => {
        const key = String.fromCharCode(65 + i);
        return `
          <div class="flex items-center gap-2 mb-2">
            <input type="${q.qType === 'single' ? 'radio' : 'checkbox'}" name="aq-ans" value="${key}" ${ansArr.includes(key) ? 'checked' : ''} />
            <strong>${key}.</strong>
            <input class="input aq-opt" data-idx="${i}" value="${escapeHtml(opt)}" placeholder="Phương án ${key}" />
          </div>
        `;
      }).join('');
    } else if (q.qType === 'true_false') {
      if (!Array.isArray(q.subItems) || !q.subItems.length) {
        q.subItems = ['a', 'b', 'c', 'd'].map(l => ({ label: l, text: '', answer: true }));
      }
      extra = q.subItems.map((si, i) => `
        <div class="flex items-center gap-2 mb-2">
          <strong>${escapeHtml(si.label)})</strong>
          <input class="input aq-tf-text" data-idx="${i}" value="${escapeHtml(si.text)}" placeholder="Nội dung ý ${escapeHtml(si.label)}" />
          <select class="select aq-tf-ans" data-idx="${i}" style="width:105px;">
            <option value="true" ${si.answer === true ? 'selected' : ''}>Đúng</option>
            <option value="false" ${si.answer === false ? 'selected' : ''}>Sai</option>
          </select>
        </div>
      `).join('');
    } else if (q.qType === 'short_answer') {
      const val = Array.isArray(q.answer) ? q.answer.join(' | ') : String(q.answer || '');
      extra = `
        <div class="form-group">
          <label class="form-label">Đáp án chấp nhận (nhiều đáp án ngăn cách bởi dấu |)</label>
          <input id="aq-short-ans" class="input" value="${escapeHtml(val)}" placeholder="VD: 1024 | 1 KB" />
        </div>
      `;
    } else {
      extra = `
        <div class="form-group">
          <label class="form-label">Gợi ý / tiêu chí chấm (GV xem khi chấm tay)</label>
          <textarea id="aq-essay-ans" class="textarea">${escapeHtml(typeof q.answer === 'string' ? q.answer : '')}</textarea>
        </div>
      `;
    }

    openDynamicModal(`
      <h3 style="margin:0 0 12px;">Soạn câu ${idx + 1} (${escapeHtml(qTypeLabel(q.qType))})</h3>
      <div class="form-group">
        <label class="form-label">Nội dung câu hỏi *</label>
        <textarea id="aq-content" class="textarea" style="min-height:90px;">${escapeHtml(q.content)}</textarea>
      </div>
      <div class="form-group">${extra}</div>
      <div class="grid grid-2" style="gap:10px;">
        <div class="form-group">
          <label class="form-label">Điểm câu hỏi</label>
          <input id="aq-pts" type="number" min="0.25" step="0.25" class="input" value="${q.points ?? 1}" />
        </div>
        <div class="form-group">
          <label class="form-label">Giải thích (chỉ hiện nếu GV cho phép)</label>
          <input id="aq-exp" class="input" value="${escapeHtml(q.explanation || '')}" />
        </div>
      </div>
      <div class="flex gap-2" style="justify-content:flex-end;">
        <button class="btn btn-outline" onclick="LuckyAssignmentsV2.renderEditorModal()">Quay lại đề</button>
        <button class="btn btn-primary" onclick="LuckyAssignmentsV2.saveInlineQuestion(${idx})">Lưu câu hỏi</button>
      </div>
    `, 'modal-lg');
  }

  function saveInlineQuestion(idx) {
    const d = ASSIGN_UI.editorDraft;
    const q = d && d.questions[idx];
    if (!q) return;
    const content = (document.getElementById('aq-content')?.value || '').trim();
    if (!content) return showToast('Vui lòng nhập nội dung câu hỏi.', 'warning');
    q.content = content;
    q.points = Math.max(0.25, Number(document.getElementById('aq-pts')?.value || 1));
    q.explanation = (document.getElementById('aq-exp')?.value || '').trim();

    if (q.qType === 'single' || q.qType === 'multiple') {
      document.querySelectorAll('.aq-opt').forEach(el => { q.options[Number(el.dataset.idx)] = el.value.trim(); });
      const checked = [...document.querySelectorAll('input[name="aq-ans"]:checked')].map(el => el.value);
      if (!checked.length) return showToast('Hãy chọn ít nhất 1 đáp án đúng.', 'warning');
      q.answer = q.qType === 'single' ? checked[0] : checked;
    } else if (q.qType === 'true_false') {
      const map = {};
      document.querySelectorAll('.aq-tf-text').forEach(el => { q.subItems[Number(el.dataset.idx)].text = el.value.trim(); });
      document.querySelectorAll('.aq-tf-ans').forEach(el => {
        const i = Number(el.dataset.idx);
        const val = el.value === 'true';
        q.subItems[i].answer = val;
        map[q.subItems[i].label] = val;
      });
      q.answer = map;
    } else if (q.qType === 'short_answer') {
      const raw = (document.getElementById('aq-short-ans')?.value || '').trim();
      const arr = raw.split('|').map(x => x.trim()).filter(Boolean);
      if (!arr.length) return showToast('Hãy nhập ít nhất 1 đáp án chấp nhận.', 'warning');
      q.answer = arr;
    } else {
      q.answer = (document.getElementById('aq-essay-ans')?.value || '').trim();
    }

    renderEditorModal();
  }

  function updateDraftQuestionPoints(idx, val) {
    const q = ASSIGN_UI.editorDraft && ASSIGN_UI.editorDraft.questions[idx];
    if (q) q.points = Math.max(0.25, Number(val || 1));
  }

  function removeDraftQuestion(idx) {
    if (!ASSIGN_UI.editorDraft) return;
    ASSIGN_UI.editorDraft.questions.splice(idx, 1);
    renderEditorModal();
  }

  async function saveEditor(targetStatus) {
    const d = ASSIGN_UI.editorDraft;
    if (!d) return;
    if (!d.title.trim()) return showToast('Vui lòng nhập tiêu đề bài tập.', 'warning');
    if (!d.classIds.length) return showToast('Vui lòng chọn ít nhất 1 lớp áp dụng.', 'warning');
    if (targetStatus === 'published' && !d.questions.length) {
      return showToast('Bài tập cần ít nhất 1 câu hỏi trước khi giao.', 'warning');
    }

    // Chặn rõ ràng mọi loại câu hỏi không được hỗ trợ & câu tự chấm thiếu đáp án
    for (let i = 0; i < d.questions.length; i++) {
      const q = d.questions[i];
      if (!SUPPORTED_ALL_TYPES.includes(q.qType)) {
        return showToast(`Câu ${i + 1} (${qTypeLabel(q.qType)}) không được hỗ trợ trực tuyến. Vui lòng gỡ câu này.`, 'error', 5000);
      }
      if (targetStatus === 'published' && !String(q.content || '').trim()) {
        return showToast(`Câu ${i + 1} chưa có nội dung.`, 'warning');
      }
      if (targetStatus === 'published' && SUPPORTED_AUTO_TYPES.includes(q.qType)) {
        const emptyAns = q.answer === null || q.answer === undefined || q.answer === '' ||
          (Array.isArray(q.answer) && q.answer.length === 0);
        if (emptyAns) {
          return showToast(`Câu ${i + 1} chưa có đáp án. Vui lòng bổ sung đáp án hoặc lưu nháp.`, 'warning', 4500);
        }
      }
    }

    const totalPoints = Math.round(d.questions.reduce((s, q) => s + Math.max(0, Number(q.points ?? 1)), 0) * 100) / 100;
    const questionsChanged = JSON.stringify(d.questions) !== d.originalQuestionSig;
    const nextVersion = (d.hasSubmissions && questionsChanged) ? d.version + 1 : d.version;
    const nowIso = new Date().toISOString();

    const record = {
      id: d.id,
      title: d.title.trim(),
      description: d.description.trim(),
      subject: d.subject.trim() || 'Chung',
      status: targetStatus,
      openAt: fromDatetimeLocalValue(d.openAt),
      dueAt: fromDatetimeLocalValue(d.dueAt),
      allowLate: Boolean(d.allowLate),
      timeLimitMin: Math.max(0, Number(d.timeLimitMin || 0)),
      maxAttempts: Math.max(0, Number(d.maxAttempts ?? 1)),
      showAnswersMode: d.showAnswersMode || 'after_submit',
      trueFalseMode: d.trueFalseMode || 'full',
      shortAnswerTolerance: Number(d.shortAnswerTolerance ?? 0.01),
      accessCode: String(d.accessCode || '').trim(),
      requireStudentCode: Boolean(d.requireStudentCode),
      questionsSnapshot: JSON.parse(JSON.stringify(d.questions)),
      totalPoints,
      version: nextVersion,
      authorName: 'Giáo viên',
      createdAt: (DB.assignments.find(a => a.id === d.id)?.createdAt) || nowIso,
      updatedAt: nowIso
    };

    if (!Array.isArray(DB.assignments)) DB.assignments = [];
    if (!Array.isArray(DB.assignmentClasses)) DB.assignmentClasses = [];

    const existingIdx = DB.assignments.findIndex(a => a.id === record.id);
    if (existingIdx >= 0) DB.assignments[existingIdx] = record;
    else DB.assignments.unshift(record);

    // Cập nhật assignment_classes (dùng xóa mềm cho lớp bị bỏ chọn)
    const existingLinks = DB.assignmentClasses.filter(ac => ac.assignmentId === record.id);
    for (const link of existingLinks) {
      if (!d.classIds.includes(link.classId)) {
        DB.assignmentClasses = DB.assignmentClasses.filter(x => x.id !== link.id);
        if (global.LuckySyncV2) LuckySyncV2.recordSoftDelete('assignmentClasses', link.id);
      }
    }
    for (const cid of d.classIds) {
      const found = existingLinks.find(x => x.classId === cid);
      if (!found) {
        const cls = DB.classes.find(c => c.id === cid);
        DB.assignmentClasses.push({
          id: uid('ac'),
          assignmentId: record.id,
          classId: cid,
          schoolId: cls ? cls.schoolId : '',
          gradeId: cls ? cls.gradeId : '',
          createdAt: nowIso,
          updatedAt: nowIso
        });
      }
    }

    await saveDB(true);
    closeDynamicModal();
    renderTeacherAssignmentsView();
    showToast(
      targetStatus === 'published'
        ? `Đã giao bài "${record.title}" cho ${d.classIds.length} lớp!`
        : `Đã lưu nháp bài "${record.title}".`,
      'success'
    );
  }

  async function changeStatus(id, newStatus) {
    const a = (DB.assignments || []).find(x => x.id === id);
    if (!a) return;
    if (newStatus === 'published' && (!Array.isArray(a.questionsSnapshot) || !a.questionsSnapshot.length)) {
      return showToast('Bài tập chưa có câu hỏi nào nên chưa thể giao.', 'warning');
    }
    a.status = newStatus;
    a.updatedAt = new Date().toISOString();
    await saveDB(true);
    renderTeacherAssignmentsView();
    showToast(newStatus === 'published' ? 'Đã mở bài tập!' : 'Đã đóng bài tập.', 'success');
  }

  async function duplicateAssignment(id) {
    const a = (DB.assignments || []).find(x => x.id === id);
    if (!a) return;
    const nowIso = new Date().toISOString();
    const copyId = uid('asg');
    const copy = {
      ...JSON.parse(JSON.stringify(a)),
      id: copyId,
      title: a.title + ' (Bản sao)',
      status: 'draft',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    DB.assignments.unshift(copy);
    for (const cid of getAssignmentClassIds(id)) {
      const cls = DB.classes.find(c => c.id === cid);
      DB.assignmentClasses.push({
        id: uid('ac'),
        assignmentId: copyId,
        classId: cid,
        schoolId: cls ? cls.schoolId : '',
        gradeId: cls ? cls.gradeId : '',
        createdAt: nowIso,
        updatedAt: nowIso
      });
    }
    await saveDB(true);
    renderTeacherAssignmentsView();
    showToast('Đã nhân bản bài tập ở trạng thái Nháp.', 'success');
  }

  function deleteAssignment(id) {
    confirmDialog('Xóa bài tập trực tuyến', 'Bài tập sẽ bị ẩn (xóa mềm) khỏi giáo viên và học sinh. Lịch sử điểm vòng quay không bị ảnh hưởng.', async () => {
      const links = (DB.assignmentClasses || []).filter(ac => ac.assignmentId === id);
      DB.assignments = (DB.assignments || []).filter(x => x.id !== id);
      DB.assignmentClasses = (DB.assignmentClasses || []).filter(ac => ac.assignmentId !== id);
      if (global.LuckySyncV2) {
        LuckySyncV2.recordSoftDelete('assignments', id);
        for (const l of links) LuckySyncV2.recordSoftDelete('assignmentClasses', l.id);
      }
      await saveDB(true);
      renderTeacherAssignmentsView();
      showToast('Đã xóa mềm bài tập.', 'info');
    });
  }

  // =========================================================================
  // PHẦN 2: THỐNG KÊ TRỰC TIẾP (POLLING 5S QUA RPC) + CHẤM TỰ LUẬN + XUẤT EXCEL
  // =========================================================================

  function openStats(assignmentId) {
    ASSIGN_UI.view = 'stats';
    ASSIGN_UI.selectedAssignmentId = assignmentId;
    const cids = getAssignmentClassIds(assignmentId);
    ASSIGN_UI.statsClassId = (RUNTIME.selectedClassId && cids.includes(RUNTIME.selectedClassId)) ? RUNTIME.selectedClassId : '';
    ASSIGN_UI.statsData = null;
    ASSIGN_UI.statsError = '';
    ASSIGN_UI.statsLiveEnabled = true;
    renderTeacherAssignmentsView();
    fetchAssignmentStats(true);
    startStatsPolling();
  }

  function backToList() {
    stopStatsPolling();
    ASSIGN_UI.view = 'list';
    renderTeacherAssignmentsView();
  }

  function toggleLivePolling() {
    ASSIGN_UI.statsLiveEnabled = !ASSIGN_UI.statsLiveEnabled;
    if (ASSIGN_UI.statsLiveEnabled) {
      startStatsPolling();
      fetchAssignmentStats(false);
    } else {
      stopStatsPolling();
    }
    const container = document.getElementById('teacher-view-container');
    if (container && ASSIGN_UI.view === 'stats') renderAssignmentStatsView(container);
  }

  async function fetchAssignmentStats(isFirst) {
    const aId = ASSIGN_UI.selectedAssignmentId;
    if (!aId) return;
    const clsId = ASSIGN_UI.statsClassId || '';

    try {
      if (isCloudConfigured() && RUNTIME.teacherToken) {
        const sb = getSupabaseClient(true);
        const { data, error } = await sb.rpc('teacher_get_assignment_stats', {
          p_assignment_id: aId,
          p_class_id: clsId
        });
        if (error) throw error;
        if (!data || !data.ok) throw new Error((data && data.error) || 'Không tải được thống kê.');
        ASSIGN_UI.statsData = data;
        ASSIGN_UI.statsError = '';
        ASSIGN_UI.statsLastUpdated = new Date().toISOString();
      } else {
        // Chế độ cục bộ (offline/chưa kết nối Supabase)
        const a = (DB.assignments || []).find(x => x.id === aId);
        if (!a) throw new Error('Không tìm thấy bài tập.');
        const cids = getAssignmentClassIds(aId);
        const students = (DB.students || []).filter(s =>
          !s.deletedAt && cids.includes(s.classId) && (!clsId || s.classId === clsId)
        );
        const attempts = (DB.assignmentAttempts || []).filter(t =>
          !t.deletedAt && t.assignmentId === aId && (!clsId || t.classId === clsId)
        );
        ASSIGN_UI.statsData = {
          ok: true,
          serverTime: new Date().toISOString(),
          assignment: a,
          students,
          attempts
        };
        ASSIGN_UI.statsError = '';
        ASSIGN_UI.statsLastUpdated = new Date().toISOString();
      }
    } catch (err) {
      ASSIGN_UI.statsError = err.message || String(err);
    }

    if (RUNTIME.role === 'teacher' && RUNTIME.teacherTab === 'assignments' && ASSIGN_UI.view === 'stats') {
      const container = document.getElementById('teacher-view-container');
      if (container) {
        // Chỉ re-render nếu không có modal đang mở để tránh làm gián đoạn việc chấm tự luận
        const modal = document.getElementById('modal-dynamic');
        if (isFirst || !modal || modal.classList.contains('hidden')) {
          renderAssignmentStatsView(container);
        }
      }
    }
  }

  function computeStatsMetrics(data) {
    const students = (data && data.students) || [];
    const attempts = (data && data.attempts) || [];
    const byStudent = new Map();
    for (const t of attempts) {
      if (!byStudent.has(t.studentId)) byStudent.set(t.studentId, []);
      byStudent.get(t.studentId).push(t);
    }

    let notStarted = 0, inProgress = 0, submittedOnTime = 0, submittedLate = 0, pendingManual = 0;
    const rows = [];
    const scoresForAvg = [];
    const maxScoreRef = Number((data && data.assignment && data.assignment.totalPoints) || 10) || 10;

    for (const st of students) {
      const stAttempts = (byStudent.get(st.id) || []).sort((a, b) => Number(b.attemptNumber || 0) - Number(a.attemptNumber || 0));
      const completed = stAttempts.filter(t => t.status === 'submitted' || t.status === 'late');
      const active = stAttempts.find(t => t.status === 'in_progress');
      // Lấy lần làm có điểm cao nhất (hoặc mới nhất)
      const best = completed.length
        ? completed.reduce((b, cur) => Number(cur.totalScore || 0) >= Number(b.totalScore || 0) ? cur : b, completed[0])
        : null;

      let state = 'not_started';
      if (best) {
        state = best.isLate ? 'late' : 'submitted';
        if (best.isLate) submittedLate++;
        else submittedOnTime++;
        if (best.gradingStatus === 'pending_manual') pendingManual++;
        scoresForAvg.push(Number(best.totalScore || 0));
      } else if (active) {
        state = 'in_progress';
        inProgress++;
      } else {
        notStarted++;
      }

      rows.push({ student: st, state, best, active, attemptCount: stAttempts.length });
    }

    const avgScore = scoresForAvg.length
      ? Math.round((scoresForAvg.reduce((s, v) => s + v, 0) / scoresForAvg.length) * 100) / 100
      : 0;

    // Phân bố điểm theo 5 mức tỷ lệ %
    const dist = [0, 0, 0, 0, 0]; // 0-20%, 20-40%, 40-60%, 60-80%, 80-100%
    for (const sc of scoresForAvg) {
      const pct = maxScoreRef > 0 ? (sc / maxScoreRef) * 100 : 0;
      const bucket = Math.min(4, Math.max(0, Math.floor(pct / 20)));
      dist[bucket]++;
    }

    // Câu sai nhiều nhất (tính trên bài đã nộp, tôn trọng snapshot từng lượt)
    const missMap = new Map();
    for (const r of rows) {
      if (!r.best || !Array.isArray(r.best.itemResults)) continue;
      const snap = Array.isArray(r.best.questionSnapshot) ? r.best.questionSnapshot : ((data.assignment && data.assignment.questionsSnapshot) || []);
      for (const ir of r.best.itemResults) {
        if (ir.qType === 'essay') continue;
        const qObj = snap.find(q => q.id === ir.questionId);
        if (!missMap.has(ir.questionId)) {
          missMap.set(ir.questionId, {
            id: ir.questionId,
            content: qObj ? qObj.content : ir.questionId,
            qType: ir.qType,
            total: 0,
            wrong: 0
          });
        }
        const entry = missMap.get(ir.questionId);
        entry.total++;
        if (ir.isCorrect === false) entry.wrong++;
      }
    }
    const mostMissed = [...missMap.values()]
      .filter(x => x.total > 0)
      .map(x => ({ ...x, wrongRate: Math.round((x.wrong / x.total) * 100) }))
      .sort((a, b) => b.wrongRate - a.wrongRate || b.wrong - a.wrong);

    return {
      totalStudents: students.length,
      notStarted, inProgress, submittedOnTime, submittedLate,
      submittedTotal: submittedOnTime + submittedLate,
      pendingManual, avgScore, maxScoreRef, dist, mostMissed, rows
    };
  }

  function renderAssignmentStatsView(container) {
    destroyAllCharts();
    const aId = ASSIGN_UI.selectedAssignmentId;
    const a = (DB.assignments || []).find(x => x.id === aId) || (ASSIGN_UI.statsData && ASSIGN_UI.statsData.assignment);
    const cids = getAssignmentClassIds(aId);
    const data = ASSIGN_UI.statsData;
    const metrics = data ? computeStatsMetrics(data) : null;

    container.innerHTML = `
      <div class="page-header">
        <div>
          <button class="btn btn-sm btn-outline mb-2" onclick="LuckyAssignmentsV2.backToList()"><i data-lucide="arrow-left" style="width:14px;height:14px;"></i> Quay lại danh sách bài tập</button>
          <h1 class="page-title" style="margin:0;">THỐNG KÊ TRỰC TIẾP: ${escapeHtml(a ? a.title : '')}</h1>
          <div class="flex items-center gap-2 flex-wrap mt-1">
            <span class="badge ${ASSIGN_UI.statsLiveEnabled ? 'badge-success' : 'badge-outline'}">${ASSIGN_UI.statsLiveEnabled ? '● LIVE mỗi 5s (RPC)' : 'Tạm dừng tự cập nhật'}</span>
            ${ASSIGN_UI.statsLastUpdated ? `<span class="text-muted" style="font-size:12.5px;">Cập nhật lúc ${escapeHtml(formatDateTime(ASSIGN_UI.statsLastUpdated))}</span>` : ''}
          </div>
        </div>
        <div class="flex gap-2 flex-wrap">
          <select class="select" style="width:auto;" onchange="LuckyAssignmentsV2.setStatsClass(this.value)">
            <option value="" ${!ASSIGN_UI.statsClassId ? 'selected' : ''}>Tất cả lớp được giao</option>
            ${cids.map(cid => {
              const cls = DB.classes.find(c => c.id === cid);
              return `<option value="${escapeHtml(cid)}" ${ASSIGN_UI.statsClassId === cid ? 'selected' : ''}>Lớp ${escapeHtml(cls ? cls.name : cid)}</option>`;
            }).join('')}
          </select>
          <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.toggleLivePolling()">${ASSIGN_UI.statsLiveEnabled ? 'Tạm dừng' : 'Bật Live 5s'}</button>
          <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.fetchAssignmentStats(true)">Làm mới</button>
          <button class="btn btn-sm btn-success" onclick="LuckyAssignmentsV2.exportStatsExcel()"><i data-lucide="download" style="width:14px;height:14px;"></i> Xuất Excel</button>
        </div>
      </div>

      ${ASSIGN_UI.statsError ? `
        <div class="card mb-4" style="border-color:rgba(255,100,124,0.45);background:rgba(255,100,124,0.08);">
          <strong class="text-danger">Lỗi tải thống kê:</strong> ${escapeHtml(ASSIGN_UI.statsError)}
        </div>
      ` : ''}

      ${!metrics ? `<div class="empty-state"><p class="text-sub">Đang tải dữ liệu thống kê...</p></div>` : `
        <div class="grid grid-4 mb-4" style="gap:12px;">
          <div class="card" style="text-align:center;padding:16px;">
            <div class="text-sub" style="font-size:12.5px;font-weight:700;">CHƯA LÀM</div>
            <div class="mono-num text-muted" style="font-size:32px;font-weight:800;">${metrics.notStarted}</div>
          </div>
          <div class="card" style="text-align:center;padding:16px;">
            <div class="text-sub" style="font-size:12.5px;font-weight:700;">ĐANG LÀM</div>
            <div class="mono-num text-cyan" style="font-size:32px;font-weight:800;">${metrics.inProgress}</div>
          </div>
          <div class="card" style="text-align:center;padding:16px;">
            <div class="text-sub" style="font-size:12.5px;font-weight:700;">ĐÃ NỘP / NỘP TRỄ</div>
            <div class="mono-num text-success" style="font-size:32px;font-weight:800;">${metrics.submittedOnTime}<span class="text-warning" style="font-size:20px;"> / ${metrics.submittedLate}</span></div>
          </div>
          <div class="card" style="text-align:center;padding:16px;">
            <div class="text-sub" style="font-size:12.5px;font-weight:700;">ĐIỂM TRUNG BÌNH</div>
            <div class="mono-num text-primary" style="font-size:32px;font-weight:800;">${metrics.avgScore}<span class="text-muted" style="font-size:16px;">/${metrics.maxScoreRef}</span></div>
          </div>
        </div>

        ${metrics.pendingManual > 0 ? `
          <div class="card mb-4" style="border-color:rgba(130,101,245,0.45);background:rgba(130,101,245,0.1);">
            <strong class="text-purple">Có ${metrics.pendingManual} bài nộp có câu tự luận chờ giáo viên chấm điểm.</strong>
          </div>
        ` : ''}

        <div class="grid grid-2 mb-4">
          <div class="card">
            <h3 style="margin:0 0 12px;font-size:16px;">Phân bố điểm (${metrics.submittedTotal}/${metrics.totalStudents} em đã nộp)</h3>
            <div style="height:220px;"><canvas id="lc-stats-dist-chart"></canvas></div>
          </div>
          <div class="card">
            <h3 style="margin:0 0 12px;font-size:16px;">Câu sai nhiều nhất</h3>
            ${metrics.mostMissed.length ? `
              <div style="max-height:220px;overflow-y:auto;display:grid;gap:8px;">
                ${metrics.mostMissed.slice(0, 6).map(m => `
                  <div style="padding:8px 10px;border:1px solid var(--border);border-radius:9px;">
                    <div class="flex items-center justify-between gap-2">
                      <span style="font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(m.content)}</span>
                      <span class="badge ${m.wrongRate >= 50 ? 'badge-danger' : 'badge-warning'}">Sai ${m.wrong}/${m.total} (${m.wrongRate}%)</span>
                    </div>
                  </div>
                `).join('')}
              </div>
            ` : '<p class="text-muted" style="margin:0;font-size:13.5px;">Chưa có đủ bài nộp trắc nghiệm/đúng-sai/trả lời ngắn.</p>'}
          </div>
        </div>

        <div class="card">
          <h3 style="margin:0 0 12px;font-size:16px;">Chi tiết theo học sinh</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr><th>Học sinh</th><th>Lớp</th><th>Tổ</th><th>Trạng thái</th><th>Số lần</th><th>Tự động</th><th>Tự luận</th><th>Tổng điểm</th><th>Thao tác</th></tr>
              </thead>
              <tbody>
                ${metrics.rows.map(r => {
                  const cls = DB.classes.find(c => c.id === r.student.classId);
                  const stateHtml = r.state === 'submitted' ? '<span class="badge badge-success">Đã nộp</span>'
                    : r.state === 'late' ? '<span class="badge badge-warning">Nộp trễ</span>'
                    : r.state === 'in_progress' ? '<span class="badge badge-cyan">Đang làm</span>'
                    : '<span class="badge badge-outline">Chưa làm</span>';
                  return `
                    <tr>
                      <td><strong>${escapeHtml(r.student.fullName)}</strong></td>
                      <td>${escapeHtml(cls ? cls.name : '')}</td>
                      <td>${escapeHtml(r.student.group || '')}</td>
                      <td>${stateHtml} ${r.best && r.best.gradingStatus === 'pending_manual' ? '<span class="badge badge-purple">Chờ chấm TL</span>' : ''}</td>
                      <td class="mono-num">${r.attemptCount}</td>
                      <td class="mono-num">${r.best ? r.best.autoScore : '—'}</td>
                      <td class="mono-num">${r.best ? r.best.manualScore : '—'}</td>
                      <td class="mono-num"><strong>${r.best ? `${r.best.totalScore}/${r.best.maxScore}` : '—'}</strong></td>
                      <td>${r.best ? `<button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.openAttemptDetailModal('${r.best.id}')">Xem / Chấm</button>` : '—'}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      `}
    `;

    // Vẽ biểu đồ phân bố điểm
    const canvas = document.getElementById('lc-stats-dist-chart');
    if (canvas && global.Chart && metrics) {
      RUNTIME.charts.assignDist = new Chart(canvas, {
        type: 'bar',
        data: {
          labels: ['0–20%', '20–40%', '40–60%', '60–80%', '80–100%'],
          datasets: [{
            label: 'Số học sinh',
            data: metrics.dist,
            backgroundColor: ['#FF647C', '#F97316', '#FFB84D', '#2878F0', '#22C58B'],
            borderRadius: 8
          }]
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          scales: {
            x: { ticks: { color: '#9CAFC9' }, grid: { display: false } },
            y: { beginAtZero: true, ticks: { stepSize: 1, color: '#9CAFC9' }, grid: { color: 'rgba(156,175,201,0.1)' } }
          },
          plugins: { legend: { display: false } }
        }
      });
    }
    refreshIcons();
  }

  function setStatsClass(cid) {
    ASSIGN_UI.statsClassId = cid;
    fetchAssignmentStats(true);
  }

  function openAttemptDetailModal(attemptId) {
    const data = ASSIGN_UI.statsData;
    const att = data && (data.attempts || []).find(t => t.id === attemptId);
    if (!att) return;
    const st = (data.students || []).find(s => s.id === att.studentId);
    const snap = Array.isArray(att.questionSnapshot) && att.questionSnapshot.length
      ? att.questionSnapshot
      : (data.assignment?.questionsSnapshot || []);
    const results = Array.isArray(att.itemResults) ? att.itemResults : [];
    const manual = att.manualGrades || {};

    openDynamicModal(`
      <div style="max-height:78vh;overflow-y:auto;padding-right:4px;">
        <h3 style="margin:0 0 4px;">Bài làm của: ${escapeHtml(st ? st.fullName : att.studentId)}</h3>
        <p class="text-sub" style="margin:0 0 14px;font-size:13.5px;">
          Lần #${att.attemptNumber} · Phiên bản đề v${att.assignmentVersion || 1} · Nộp lúc: ${escapeHtml(formatDateTime(att.submittedAt || ''))}
          ${att.isLate ? ' · <strong class="text-warning">Nộp trễ</strong>' : ''}
          · Điểm hiện tại: <strong class="text-cyan">${att.totalScore}/${att.maxScore}</strong>
        </p>
        <div style="display:grid;gap:12px;">
          ${snap.map((q, idx) => {
            const u = att.answers ? att.answers[q.id] : undefined;
            const ir = results.find(x => x.questionId === q.id);
            const uText = q.qType === 'true_false'
              ? (u && typeof u === 'object' ? Object.entries(u).map(([k, v]) => `${k}: ${v ? 'Đúng' : 'Sai'}`).join(', ') : '(Chưa chọn)')
              : (Array.isArray(u) ? u.join(', ') : String(u ?? '(Bỏ trống)'));
            const isEssay = q.qType === 'essay';
            return `
              <div class="card" style="padding:12px;background:rgba(8,15,31,0.65);">
                <div class="flex items-center justify-between flex-wrap gap-2 mb-1">
                  <strong>Câu ${idx + 1} (${escapeHtml(qTypeLabel(q.qType))})</strong>
                  ${isEssay
                    ? `<span class="badge badge-purple">Tự luận · Tối đa ${q.points ?? 1}đ</span>`
                    : `<span class="badge ${ir && ir.isCorrect ? 'badge-success' : 'badge-danger'}">${ir && ir.isCorrect ? 'Đúng' : 'Chưa đúng'} (${ir ? ir.earned : 0}/${q.points ?? 1}đ)</span>`
                  }
                </div>
                <div style="margin-bottom:6px;font-size:14px;">${escapeHtml(q.content)}</div>
                <div style="font-size:13.5px;" class="mb-1"><strong class="text-cyan">HS trả lời:</strong> ${escapeHtml(uText)}</div>
                ${!isEssay ? `<div style="font-size:13px;" class="text-success"><strong>Đáp án chuẩn:</strong> ${escapeHtml(formatAnswerDisplay(q))}</div>` : `
                  <div style="font-size:13px;" class="text-muted mb-2"><strong>Gợi ý chấm:</strong> ${escapeHtml(typeof q.answer === 'string' ? q.answer : '') || '(Không có)'}</div>
                  <div class="flex items-center gap-2">
                    <label style="font-size:13px;">Chấm điểm (0 – ${q.points ?? 1}):</label>
                    <input type="number" class="input lc-essay-grade" data-qid="${q.id}" min="0" max="${q.points ?? 1}" step="0.25" style="width:90px;" value="${manual[q.id] ?? ''}" />
                  </div>
                `}
              </div>
            `;
          }).join('')}
        </div>
        <div class="form-group mt-3">
          <label class="form-label">Nhận xét của giáo viên</label>
          <textarea id="lc-teacher-fb" class="textarea" style="min-height:60px;" placeholder="Ghi lời phê hoặc hướng dẫn sửa lỗi...">${escapeHtml(att.teacherFeedback || '')}</textarea>
        </div>
      </div>
      <div class="flex gap-2 pt-3" style="justify-content:flex-end;border-top:1px solid var(--border);">
        <button class="btn btn-outline" onclick="closeDynamicModal()">Đóng</button>
        <button class="btn btn-primary" onclick="LuckyAssignmentsV2.saveEssayGrades('${att.id}')">Lưu điểm &amp; Nhận xét</button>
      </div>
    `, 'modal-lg');
  }

  async function saveEssayGrades(attemptId) {
    const manualGrades = {};
    document.querySelectorAll('.lc-essay-grade').forEach(el => {
      const qid = el.dataset.qid;
      const val = el.value === '' ? 0 : Math.max(0, Math.min(Number(el.max || 100), Number(el.value || 0)));
      manualGrades[qid] = val;
    });
    const feedback = (document.getElementById('lc-teacher-fb')?.value || '').trim();

    try {
      if (isCloudConfigured() && RUNTIME.teacherToken) {
        const sb = getSupabaseClient(true);
        const { data, error } = await sb.rpc('teacher_grade_essay', {
          p_attempt_id: attemptId,
          p_manual_grades: manualGrades,
          p_teacher_feedback: feedback
        });
        if (error) throw error;
        if (!data || !data.ok) throw new Error((data && data.error) || 'Không lưu được điểm.');
      } else {
        const att = (DB.assignmentAttempts || []).find(t => t.id === attemptId);
        if (!att) return;
        const mTotal = Object.values(manualGrades).reduce((s, v) => s + Number(v || 0), 0);
        att.manualGrades = manualGrades;
        att.manualScore = Math.round(mTotal * 100) / 100;
        att.totalScore = Math.min(att.maxScore || 9999, Math.round((Number(att.autoScore || 0) + mTotal) * 100) / 100);
        att.gradingStatus = 'graded';
        att.teacherFeedback = feedback;
        att.updatedAt = new Date().toISOString();
        await saveDB(false);
      }
      closeDynamicModal();
      showToast('Đã lưu điểm tự luận & nhận xét!', 'success');
      fetchAssignmentStats(true);
    } catch (err) {
      showToast('Lỗi lưu điểm: ' + err.message, 'error');
    }
  }

  function exportStatsExcel() {
    if (!global.XLSX || !ASSIGN_UI.statsData) return showToast('Chưa có dữ liệu thống kê để xuất.', 'warning');
    const a = ASSIGN_UI.statsData.assignment;
    const m = computeStatsMetrics(ASSIGN_UI.statsData);
    const sheet1Rows = [
      ['STT', 'Họ và tên', 'Lớp', 'Tổ', 'Trạng thái', 'Số lần làm', 'Điểm tự động', 'Điểm tự luận', 'Tổng điểm', 'Điểm tối đa', 'Nộp lúc', 'Nộp trễ'],
      ...m.rows.map((r, i) => {
        const cls = DB.classes.find(c => c.id === r.student.classId);
        const stLabel = r.state === 'submitted' ? 'Đã nộp' : r.state === 'late' ? 'Nộp trễ' : r.state === 'in_progress' ? 'Đang làm' : 'Chưa làm';
        return [
          i + 1, r.student.fullName, cls ? cls.name : '', r.student.group || '', stLabel,
          r.attemptCount, r.best ? r.best.autoScore : '', r.best ? r.best.manualScore : '',
          r.best ? r.best.totalScore : '', r.best ? r.best.maxScore : m.maxScoreRef,
          r.best && r.best.submittedAt ? formatDateTime(r.best.submittedAt) : '',
          r.best && r.best.isLate ? 'Có' : 'Không'
        ];
      })
    ];
    const sheet2Rows = [
      ['STT', 'Nội dung câu hỏi', 'Loại câu', 'Số bài sai', 'Tổng bài nộp', 'Tỷ lệ sai (%)'],
      ...m.mostMissed.map((x, i) => [i + 1, x.content, qTypeLabel(x.qType), x.wrong, x.total, x.wrongRate])
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet1Rows), 'Bang diem bai tap');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet2Rows), 'Cau sai nhieu nhat');
    XLSX.writeFile(wb, `thong-ke-${vnNorm((a && a.title) || 'bai-tap').replace(/\s+/g, '-')}.xlsx`);
    showToast('Đã xuất file Excel thống kê bài tập!', 'success');
  }

  // =========================================================================
  // PHẦN 3: HỌC SINH – LÀM BÀI TRỰC TUYẾN & TRA CỨU ĐIỂM QUA RPC
  // =========================================================================

  async function loadStudentAssignmentsForClass(classId) {
    if (!classId) return [];
    if (isCloudConfigured()) {
      ASSIGN_UI.studentListLoading = true;
      ASSIGN_UI.studentListError = '';
      try {
        const sb = getSupabaseClient(false);
        const { data, error } = await sb.rpc('student_list_assignments', { p_class_id: classId });
        if (error) throw error;
        const arr = Array.isArray(data) ? data : [];
        ASSIGN_UI.studentListCache[classId] = arr;
        return arr;
      } catch (err) {
        ASSIGN_UI.studentListError = err.message || String(err);
        return ASSIGN_UI.studentListCache[classId] || [];
      } finally {
        ASSIGN_UI.studentListLoading = false;
      }
    }
    // Chế độ cục bộ (KHÔNG gửi đáp án ra danh sách)
    const cidsMatch = (aid) => getAssignmentClassIds(aid).includes(classId);
    const localList = (DB.assignments || [])
      .filter(a => !a.deletedAt && (a.status === 'published' || a.status === 'closed') && cidsMatch(a.id))
      .map(a => ({
        id: a.id, title: a.title, description: a.description || '', subject: a.subject || 'Chung',
        status: a.status, openAt: a.openAt || '', dueAt: a.dueAt || '', allowLate: a.allowLate !== false,
        timeLimitMin: a.timeLimitMin || 0, maxAttempts: a.maxAttempts ?? 1,
        showAnswersMode: a.showAnswersMode || 'after_submit',
        requiresAccessCode: Boolean(a.accessCode),
        requireStudentCode: Boolean(a.requireStudentCode),
        questionCount: Array.isArray(a.questionsSnapshot) ? a.questionsSnapshot.length : 0,
        totalPoints: a.totalPoints || 0, version: a.version || 1
      }));
    ASSIGN_UI.studentListCache[classId] = localList;
    return localList;
  }

  function renderStudentOnlineAssignmentsHtml(cls) {
    if (!cls) return '';
    // Nếu HS đang làm bài trực tuyến -> render khung làm bài tối ưu điện thoại
    if (ASSIGN_UI.studentActiveAttempt) {
      return renderStudentQuizRunnerHtml();
    }
    if (ASSIGN_UI.studentActiveResult) {
      return renderStudentResultHtml();
    }

    const list = ASSIGN_UI.studentListCache[cls.id] || [];
    const receipts = getStudentReceipts(null, cls.id);

    if (!ASSIGN_UI.studentListLoading && !list.length && !ASSIGN_UI.studentListCache['__loaded_' + cls.id]) {
      ASSIGN_UI.studentListCache['__loaded_' + cls.id] = true;
      loadStudentAssignmentsForClass(cls.id).then(() => {
        if (RUNTIME.role === 'student' && RUNTIME.studentTab === 'classroom') renderStudentClassroomView();
      });
    }

    if (!list.length && !ASSIGN_UI.studentListLoading) {
      return '';
    }

    return `
      <div class="card mb-4" style="border-color:rgba(53,214,242,0.4);background:linear-gradient(160deg, rgba(23,38,65,0.95), rgba(16,27,49,0.95));">
        <div class="flex items-center justify-between flex-wrap gap-2 mb-3">
          <div>
            <div class="badge badge-cyan mb-1">MỚI · LÀM TRỰC TUYẾN</div>
            <h2 style="margin:0;font-size:20px;">Bài tập trực tuyến lớp ${escapeHtml(cls.name)}</h2>
          </div>
          <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.refreshStudentList('${cls.id}')"><i data-lucide="refresh-cw" style="width:14px;height:14px;"></i> Cập nhật</button>
        </div>

        ${ASSIGN_UI.studentListLoading ? '<p class="text-sub">Đang tải bài tập mới nhất...</p>' : ''}
        ${ASSIGN_UI.studentListError ? `<p class="text-warning" style="font-size:13px;">Không tải được từ Cloud: ${escapeHtml(ASSIGN_UI.studentListError)}</p>` : ''}

        <div style="display:grid;gap:12px;">
          ${list.map(a => {
            const myRecs = receipts.filter(r => r.assignmentId === a.id);
            const lastRec = myRecs[0];
            const now = Date.now();
            const notOpenYet = a.openAt && now < new Date(a.openAt).getTime();
            const pastDue = a.dueAt && now > new Date(a.dueAt).getTime();
            const blockedClosed = a.status === 'closed' || (pastDue && !a.allowLate);

            return `
              <div style="padding:14px;border-radius:14px;border:1px solid var(--border);background:rgba(8,15,31,0.55);">
                <div class="flex items-center justify-between flex-wrap gap-2 mb-1">
                  <div class="flex gap-2 flex-wrap">
                    ${statusBadge(a.status)}
                    <span class="badge badge-purple">${escapeHtml(a.subject || 'Chung')}</span>
                    <span class="badge badge-primary">${a.questionCount} câu · ${a.totalPoints}đ</span>
                    ${a.requiresAccessCode ? '<span class="badge badge-cyan">Cần mã bài tập</span>' : ''}
                    ${a.requireStudentCode ? '<span class="badge badge-warning">Cần mã HS</span>' : ''}
                  </div>
                  ${lastRec ? `<span class="badge ${lastRec.syncStatus === 'pending' ? 'badge-warning' : 'badge-success'}">${lastRec.syncStatus === 'pending' ? 'Chưa gửi được' : 'Đã nộp'}</span>` : ''}
                </div>
                <h3 style="margin:6px 0 4px;font-size:17px;">${escapeHtml(a.title)}</h3>
                ${a.description ? `<p class="text-sub" style="margin:0 0 8px;font-size:13.5px;">${escapeHtml(a.description)}</p>` : ''}
                <div class="text-sub flex gap-3 flex-wrap mb-3" style="font-size:12.5px;">
                  ${a.openAt ? `<span>Mở: ${escapeHtml(formatDateTime(a.openAt))}</span>` : ''}
                  ${a.dueAt ? `<span class="${pastDue ? 'text-danger' : 'text-warning'}">Hạn: ${escapeHtml(formatDateTime(a.dueAt))}</span>` : ''}
                  <span>Thời gian: ${a.timeLimitMin > 0 ? a.timeLimitMin + ' phút' : 'Không giới hạn'}</span>
                  <span>Số lần: ${a.maxAttempts > 0 ? a.maxAttempts : '∞'}</span>
                </div>
                <div class="flex gap-2 flex-wrap">
                  <button class="btn btn-sm ${blockedClosed || notOpenYet ? 'btn-outline' : 'btn-cyan'}"
                    ${notOpenYet ? 'disabled' : ''}
                    onclick="LuckyAssignmentsV2.openStudentVerifyModal('${a.id}', '${cls.id}')">
                    ${notOpenYet ? 'Chưa đến giờ mở' : blockedClosed ? 'Đã đóng / Hết hạn' : 'Làm bài ngay'}
                  </button>
                  ${lastRec && lastRec.attemptSecret ? `
                    <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.viewOwnSavedResult('${lastRec.attemptId}', '${lastRec.attemptSecret}')">Xem lại bài của tôi</button>
                  ` : ''}
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;
  }

  async function refreshStudentList(classId) {
    ASSIGN_UI.studentListCache['__loaded_' + classId] = true;
    await loadStudentAssignmentsForClass(classId);
    renderStudentClassroomView();
    showToast('Đã làm mới danh sách bài tập!', 'info');
  }

  // ---------- Xác minh họ tên học sinh (chống tạo HS mới, hỗ trợ trùng tên & mã) ----------
  function openStudentVerifyModal(assignmentId, classId) {
    const a = (ASSIGN_UI.studentListCache[classId] || []).find(x => x.id === assignmentId);
    if (!a) return;
    const cls = DB.classes.find(c => c.id === classId);
    ASSIGN_UI.studentVerified = null;

    openDynamicModal(`
      <h3 style="margin:0 0 6px;">Xác nhận học sinh để làm bài</h3>
      <p class="text-sub" style="margin:0 0 14px;font-size:13.5px;">Bài tập: <strong class="text-main">${escapeHtml(a.title)}</strong> · Lớp <strong>${escapeHtml(cls ? cls.name : '')}</strong></p>

      <div class="form-group">
        <label class="form-label">Họ và tên đầy đủ của bạn *</label>
        <input id="sv-name" class="input" value="${escapeHtml(STUDENT_STATE.searchName || '')}" placeholder="Ví dụ: Nguyễn Minh Anh" onkeydown="if(event.key==='Enter') LuckyAssignmentsV2.verifyStudent('${assignmentId}','${classId}','')" />
      </div>
      ${a.requireStudentCode ? `
        <div class="form-group">
          <label class="form-label">Mã học sinh *</label>
          <input id="sv-scode" class="input" placeholder="Nhập mã học sinh do giáo viên cấp" />
        </div>
      ` : `
        <div class="form-group">
          <label class="form-label">Mã học sinh (tùy chọn – dùng khi lớp có bạn trùng tên)</label>
          <input id="sv-scode" class="input" placeholder="Để trống nếu không cần" />
        </div>
      `}
      ${a.requiresAccessCode ? `
        <div class="form-group">
          <label class="form-label">Mã bài tập *</label>
          <input id="sv-acode" class="input" placeholder="Nhập mã bài tập giáo viên cung cấp" />
        </div>
      ` : ''}

      <div id="sv-feedback" class="mb-3"></div>
      <div class="flex gap-2" style="justify-content:flex-end;">
        <button class="btn btn-outline" onclick="closeDynamicModal()">Đóng</button>
        <button class="btn btn-cyan" id="sv-submit-btn" onclick="LuckyAssignmentsV2.verifyStudent('${assignmentId}','${classId}','')">Tiếp tục</button>
      </div>
    `);
  }

  async function verifyStudent(assignmentId, classId, selectedStudentId) {
    const fullName = (document.getElementById('sv-name')?.value || '').trim();
    const studentCode = (document.getElementById('sv-scode')?.value || '').trim();
    const accessCode = (document.getElementById('sv-acode')?.value || '').trim();
    const fb = document.getElementById('sv-feedback');
    const btn = document.getElementById('sv-submit-btn');

    if (!selectedStudentId && vnNorm(fullName).length < 2) {
      if (fb) fb.innerHTML = '<div class="text-warning" style="font-size:13.5px;">Vui lòng nhập đầy đủ họ và tên.</div>';
      return;
    }

    if (btn) btn.disabled = true;
    try {
      let res;
      if (isCloudConfigured()) {
        const sb = getSupabaseClient(false);
        const { data, error } = await sb.rpc('student_verify_for_assignment', {
          p_assignment_id: assignmentId,
          p_class_id: classId,
          p_full_name: fullName,
          p_student_code: studentCode,
          p_access_code: accessCode,
          p_selected_student_id: selectedStudentId || ''
        });
        if (error) throw error;
        res = data;
      } else {
        // Chế độ cục bộ
        const a = (DB.assignments || []).find(x => x.id === assignmentId);
        if (!a) res = { ok: false, error: 'Không tìm thấy bài tập.' };
        else if (a.accessCode && vnNorm(accessCode) !== vnNorm(a.accessCode)) {
          res = { ok: false, error: 'Mã bài tập không chính xác.' };
        } else {
          let st = null;
          if (selectedStudentId) {
            st = (DB.students || []).find(s => s.id === selectedStudentId && s.classId === classId && !s.deletedAt);
          } else {
            const norm = vnNorm(fullName);
            const matches = (DB.students || []).filter(s => s.classId === classId && !s.deletedAt && vnNorm(s.fullName) === norm);
            if (!matches.length) {
              res = { ok: false, error: 'Không tìm thấy họ tên của bạn trong danh sách lớp. Vui lòng kiểm tra lại (hệ thống không tự tạo học sinh mới).' };
            } else if (matches.length > 1) {
              if (studentCode) {
                st = matches.find(s => vnNorm(s.code) === vnNorm(studentCode));
              }
              if (!st) {
                res = {
                  ok: true, status: 'multiple',
                  candidates: matches.map(s => ({
                    id: s.id, fullName: s.fullName, group: s.group || '',
                    codeHint: s.code ? '***' + s.code.slice(-3) : ''
                  }))
                };
              }
            } else {
              st = matches[0];
            }
          }
          if (!res && st) {
            if (a.requireStudentCode && vnNorm(studentCode) !== vnNorm(st.code || '')) {
              res = { ok: false, error: 'Mã học sinh không chính xác.' };
            } else {
              const myAtts = (DB.assignmentAttempts || []).filter(t => t.assignmentId === assignmentId && t.studentId === st.id && !t.deletedAt);
              const used = myAtts.filter(t => t.status === 'submitted' || t.status === 'late').length;
              const canStart = a.status === 'published'
                && (!a.openAt || Date.now() >= new Date(a.openAt).getTime())
                && (!a.dueAt || Date.now() <= new Date(a.dueAt).getTime() || a.allowLate)
                && (a.maxAttempts === 0 || used < a.maxAttempts);
              res = {
                ok: true, status: 'verified',
                student: { id: st.id, fullName: st.fullName, group: st.group || '', classId: st.classId },
                usedAttempts: used, maxAttempts: a.maxAttempts, canStartNew: canStart, myAttempts: myAtts
              };
            }
          }
        }
      }

      if (!res || !res.ok) {
        if (fb) fb.innerHTML = `<div style="padding:10px;border-radius:10px;background:rgba(255,100,124,0.12);border:1px solid rgba(255,100,124,0.35);color:#FFB8C3;font-size:13.5px;">${escapeHtml((res && res.error) || 'Không xác minh được.')}</div>`;
        return;
      }

      if (res.status === 'multiple') {
        if (fb) {
          fb.innerHTML = `
            <div style="font-size:13.5px;margin-bottom:8px;" class="text-warning">Có ${res.candidates.length} bạn trùng tên. Vui lòng chọn đúng tổ / mã của bạn:</div>
            <div style="display:grid;gap:8px;">
              ${res.candidates.map(c => `
                <button class="btn btn-outline" style="justify-content:space-between;" onclick="LuckyAssignmentsV2.verifyStudent('${assignmentId}','${classId}','${c.id}')">
                  <span><strong>${escapeHtml(c.fullName)}</strong> ${c.group ? '· ' + escapeHtml(c.group) : ''}</span>
                  <span class="badge badge-cyan">${escapeHtml(c.codeHint || 'Chọn')}</span>
                </button>
              `).join('')}
            </div>
          `;
        }
        return;
      }

      // Xác minh thành công
      STUDENT_STATE.searchName = res.student.fullName;
      ASSIGN_UI.studentVerified = {
        ...res, assignmentId, classId, studentCode, accessCode
      };

      if (res.canStartNew) {
        await startOrResumeAttempt(assignmentId, classId, res.student.id, studentCode, accessCode);
      } else {
        if (fb) {
          fb.innerHTML = `
            <div style="padding:10px;border-radius:10px;background:rgba(255,184,77,0.12);border:1px solid rgba(255,184,77,0.4);color:#FFE2A8;font-size:13.5px;">
              Xin chào <strong>${escapeHtml(res.student.fullName)}</strong>. Bạn đã dùng ${res.usedAttempts}/${res.maxAttempts === 0 ? '∞' : res.maxAttempts} lượt hoặc bài tập hiện đã đóng/hết hạn.
            </div>
          `;
        }
      }
    } catch (err) {
      if (fb) fb.innerHTML = `<div class="text-danger" style="font-size:13.5px;">Lỗi kết nối: ${escapeHtml(err.message)}</div>`;
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function startOrResumeAttempt(assignmentId, classId, studentId, studentCode, accessCode) {
    let attemptPayload;
    if (isCloudConfigured()) {
      const sb = getSupabaseClient(false);
      const { data, error } = await sb.rpc('student_start_attempt', {
        p_assignment_id: assignmentId,
        p_class_id: classId,
        p_student_id: studentId,
        p_student_code: studentCode || '',
        p_access_code: accessCode || ''
      });
      if (error) throw error;
      if (!data || !data.ok) {
        showToast((data && data.error) || 'Không thể bắt đầu làm bài.', 'error');
        return;
      }
      attemptPayload = data.attempt;
    } else {
      const a = (DB.assignments || []).find(x => x.id === assignmentId);
      if (!a) return;
      if (!Array.isArray(DB.assignmentAttempts)) DB.assignmentAttempts = [];
      let att = DB.assignmentAttempts.find(t => t.assignmentId === assignmentId && t.studentId === studentId && t.status === 'in_progress' && !t.deletedAt);
      if (!att) {
        const used = DB.assignmentAttempts.filter(t => t.assignmentId === assignmentId && t.studentId === studentId && (t.status === 'submitted' || t.status === 'late') && !t.deletedAt).length;
        att = {
          id: uid('att'), assignmentId: a.id, assignmentVersion: a.version || 1,
          classId, studentId, attemptNumber: used + 1, attemptSecret: uid('sec'),
          questionSnapshot: JSON.parse(JSON.stringify(a.questionsSnapshot || [])),
          answers: {}, itemResults: [], manualGrades: {},
          autoScore: 0, manualScore: 0, totalScore: 0, maxScore: a.totalPoints || 0,
          gradingStatus: 'auto', status: 'in_progress', isLate: false,
          startedAt: new Date().toISOString(), submittedAt: null, updatedAt: new Date().toISOString()
        };
        DB.assignmentAttempts.push(att);
        await saveDB(false);
      }
      attemptPayload = {
        id: att.id,
        attemptSecret: att.attemptSecret,
        attemptNumber: att.attemptNumber,
        assignmentVersion: att.assignmentVersion,
        startedAt: att.startedAt,
        answers: att.answers || {},
        questions: stripAnswersLocal(att.questionSnapshot), // TUYỆT ĐỐI không đưa đáp án vào UI làm bài
        timeLimitMin: a.timeLimitMin || 0,
        dueAt: a.dueAt || '',
        allowLate: a.allowLate !== false,
        title: a.title,
        description: a.description || ''
      };
    }

    // Khôi phục bản nháp cục bộ nếu mới hơn bản trên server
    const localDraft = loadLocalDraftAnswers(attemptPayload.id);
    const mergedAnswers = { ...(attemptPayload.answers || {}), ...(localDraft ? localDraft.answers : {}) };

    ASSIGN_UI.studentActiveResult = null;
    ASSIGN_UI.studentActiveAttempt = {
      assignmentId, classId,
      student: ASSIGN_UI.studentVerified.student,
      attempt: attemptPayload,
      answers: mergedAnswers,
      clientSubmissionId: uid('sub'),
      saveStatus: 'Đã sẵn sàng',
      draftTimer: null,
      countdownTimer: null,
      remainingSec: 0
    };

    closeDynamicModal();
    startStudentCountdown();
    renderStudentClassroomView();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function startStudentCountdown() {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    if (cur.countdownTimer) clearInterval(cur.countdownTimer);
    const limit = Number(cur.attempt.timeLimitMin || 0);
    if (limit <= 0) return;

    const endMs = new Date(cur.attempt.startedAt).getTime() + limit * 60000;
    const tick = () => {
      if (!ASSIGN_UI.studentActiveAttempt) { clearInterval(cur.countdownTimer); return; }
      const rem = Math.max(0, Math.floor((endMs - Date.now()) / 1000));
      cur.remainingSec = rem;
      const badge = document.getElementById('lc-stu-timer');
      if (badge) {
        const mm = String(Math.floor(rem / 60)).padStart(2, '0');
        const ss = String(rem % 60).padStart(2, '0');
        badge.textContent = `⏱ ${mm}:${ss}`;
        badge.className = rem <= 60 ? 'badge badge-danger mono-num' : 'badge badge-cyan mono-num';
      }
      if (rem <= 0) {
        clearInterval(cur.countdownTimer);
        showToast('Đã hết thời gian làm bài — hệ thống tự động nộp bài!', 'warning', 4500);
        submitStudentAttempt(true);
      }
    };
    tick();
    cur.countdownTimer = setInterval(tick, 1000);
  }

  function renderStudentQuizRunnerHtml() {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return '';
    const qs = cur.attempt.questions || [];
    const answeredCount = qs.filter(q => {
      const a = cur.answers[q.id];
      if (a === undefined || a === null || a === '') return false;
      if (Array.isArray(a)) return a.length > 0;
      if (typeof a === 'object') return Object.keys(a).length > 0;
      return true;
    }).length;

    return `
      <div class="card mb-4 lc-quiz-shell">
        <div class="flex items-center justify-between flex-wrap gap-2 mb-3 pb-3" style="border-bottom:1px solid var(--border);">
          <div>
            <div class="text-cyan" style="font-size:12px;font-weight:700;">LẦN #${cur.attempt.attemptNumber} · ${escapeHtml(cur.student.fullName)}</div>
            <h2 style="margin:2px 0 0;font-size:20px;">${escapeHtml(cur.attempt.title)}</h2>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            ${cur.attempt.timeLimitMin > 0 ? '<span id="lc-stu-timer" class="badge badge-cyan mono-num">⏱ --:--</span>' : ''}
            <span class="badge badge-outline" id="lc-stu-save-status">${escapeHtml(cur.saveStatus)}</span>
          </div>
        </div>

        <div class="flex items-center justify-between flex-wrap gap-2 mb-3" style="font-size:13px;">
          <span class="text-sub">Đã trả lời: <strong class="text-cyan" id="lc-stu-answered-count">${answeredCount}/${qs.length}</strong> câu</span>
          <div class="flex gap-1 flex-wrap">
            ${qs.map((q, idx) => {
              const a = cur.answers[q.id];
              const done = a !== undefined && a !== null && a !== '' && (!Array.isArray(a) || a.length > 0) && (typeof a !== 'object' || Object.keys(a).length > 0);
              return `<a href="#lc-q-${idx}" class="badge ${done ? 'badge-success' : 'badge-outline'}" style="text-decoration:none;min-width:28px;justify-content:center;">${idx + 1}</a>`;
            }).join('')}
          </div>
        </div>

        <div style="display:grid;gap:14px;">
          ${qs.map((q, idx) => renderStudentQuestionCard(q, idx, cur.answers[q.id])).join('')}
        </div>

        <div class="flex gap-3 flex-wrap mt-4 pt-3" style="justify-content:space-between;border-top:1px solid var(--border);">
          <button class="btn btn-outline" onclick="LuckyAssignmentsV2.exitQuiz()">Tạm thoát (đã lưu nháp)</button>
          <button class="btn btn-success btn-lg" onclick="LuckyAssignmentsV2.confirmSubmitAttempt()"><i data-lucide="send" style="width:18px;height:18px;"></i> NỘP BÀI</button>
        </div>
      </div>
    `;
  }

  function renderStudentQuestionCard(q, idx, currentAns) {
    let body = '';
    if (q.qType === 'single') {
      body = (q.options || []).map((opt, i) => {
        const key = String.fromCharCode(65 + i);
        const sel = String(currentAns || '') === key;
        return `
          <label class="lc-opt-item ${sel ? 'selected' : ''}">
            <input type="radio" name="stu_q_${q.id}" value="${key}" ${sel ? 'checked' : ''} onchange="LuckyAssignmentsV2.setAnswer('${q.id}', '${key}')" />
            <strong>${key}.</strong> <span>${escapeHtml(opt)}</span>
          </label>
        `;
      }).join('');
    } else if (q.qType === 'multiple') {
      const arr = Array.isArray(currentAns) ? currentAns : [];
      body = (q.options || []).map((opt, i) => {
        const key = String.fromCharCode(65 + i);
        const sel = arr.includes(key);
        return `
          <label class="lc-opt-item ${sel ? 'selected' : ''}">
            <input type="checkbox" value="${key}" ${sel ? 'checked' : ''} onchange="LuckyAssignmentsV2.toggleMultiAnswer('${q.id}', '${key}', this.checked)" />
            <strong>${key}.</strong> <span>${escapeHtml(opt)}</span>
          </label>
        `;
      }).join('');
    } else if (q.qType === 'true_false') {
      const map = (currentAns && typeof currentAns === 'object') ? currentAns : {};
      body = (q.subItems || []).map(si => {
        const v = map[si.label];
        return `
          <div style="padding:10px;border:1px solid var(--border);border-radius:10px;margin-bottom:8px;">
            <div style="margin-bottom:8px;font-size:14.5px;"><strong>${escapeHtml(si.label)})</strong> ${escapeHtml(si.text)}</div>
            <div class="flex gap-2">
              <button type="button" class="btn btn-sm ${v === true ? 'btn-success' : 'btn-outline'}" onclick="LuckyAssignmentsV2.setTfAnswer('${q.id}','${escapeHtml(si.label)}',true)">Đúng</button>
              <button type="button" class="btn btn-sm ${v === false ? 'btn-danger' : 'btn-outline'}" onclick="LuckyAssignmentsV2.setTfAnswer('${q.id}','${escapeHtml(si.label)}',false)">Sai</button>
            </div>
          </div>
        `;
      }).join('');
    } else if (q.qType === 'short_answer') {
      body = `<input class="input" style="font-size:16px;" value="${escapeHtml(currentAns ?? '')}" placeholder="Nhập câu trả lời của bạn..." oninput="LuckyAssignmentsV2.setAnswer('${q.id}', this.value, false)" />`;
    } else {
      body = `<textarea class="textarea" style="min-height:110px;font-size:15.5px;" placeholder="Trình bày câu trả lời tự luận của bạn..." oninput="LuckyAssignmentsV2.setAnswer('${q.id}', this.value, false)">${escapeHtml(currentAns ?? '')}</textarea>`;
    }

    return `
      <div id="lc-q-${idx}" style="padding:16px;border-radius:14px;border:1px solid var(--border);background:rgba(8,15,31,0.55);">
        <div class="flex items-center justify-between flex-wrap gap-2 mb-2">
          <strong class="text-cyan" style="font-size:15px;">Câu ${idx + 1}</strong>
          <span class="badge badge-outline" style="font-size:11.5px;">${escapeHtml(qTypeLabel(q.qType))} · ${q.points ?? 1} điểm</span>
        </div>
        <div class="academic-content mb-3" style="font-size:16px;line-height:1.55;white-space:pre-line;">${escapeHtml(q.content)}</div>
        <div style="display:grid;gap:8px;">${body}</div>
      </div>
    `;
  }

  function setAnswer(qid, value, rerender = true) {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    cur.answers[qid] = value;
    scheduleDraftSave();
    if (rerender) renderStudentClassroomView();
    else updateAnsweredCounter();
  }

  function toggleMultiAnswer(qid, key, checked) {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    const prev = Array.isArray(cur.answers[qid]) ? [...cur.answers[qid]] : [];
    const next = checked ? [...new Set([...prev, key])] : prev.filter(x => x !== key);
    cur.answers[qid] = next;
    scheduleDraftSave();
    renderStudentClassroomView();
  }

  function setTfAnswer(qid, label, val) {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    const prev = (cur.answers[qid] && typeof cur.answers[qid] === 'object') ? { ...cur.answers[qid] } : {};
    prev[label] = val;
    cur.answers[qid] = prev;
    scheduleDraftSave();
    renderStudentClassroomView();
  }

  function updateAnsweredCounter() {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    const qs = cur.attempt.questions || [];
    const c = qs.filter(q => {
      const a = cur.answers[q.id];
      if (a === undefined || a === null || a === '') return false;
      if (Array.isArray(a)) return a.length > 0;
      if (typeof a === 'object') return Object.keys(a).length > 0;
      return true;
    }).length;
    const el = document.getElementById('lc-stu-answered-count');
    if (el) el.textContent = `${c}/${qs.length}`;
  }

  function scheduleDraftSave() {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    // Lưu cục bộ NGAY lập tức
    saveLocalDraftAnswers(cur.attempt.id, cur.answers);
    cur.saveStatus = 'Đang lưu nháp...';
    const stEl = document.getElementById('lc-stu-save-status');
    if (stEl) stEl.textContent = cur.saveStatus;

    clearTimeout(cur.draftTimer);
    cur.draftTimer = setTimeout(async () => {
      if (!ASSIGN_UI.studentActiveAttempt) return;
      try {
        if (isCloudConfigured() && navigator.onLine) {
          const sb = getSupabaseClient(false);
          const { error } = await sb.rpc('student_save_attempt_draft', {
            p_attempt_id: cur.attempt.id,
            p_attempt_secret: cur.attempt.attemptSecret,
            p_answers: cur.answers
          });
          if (error) throw error;
          cur.saveStatus = 'Đã lưu nháp lên Cloud';
        } else {
          cur.saveStatus = 'Đã lưu nháp trên máy';
        }
      } catch (e) {
        cur.saveStatus = 'Đã lưu nháp trên máy (mất mạng)';
      }
      const el = document.getElementById('lc-stu-save-status');
      if (el) el.textContent = cur.saveStatus;
    }, 900);
  }

  function confirmSubmitAttempt() {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    const qs = cur.attempt.questions || [];
    const unanswered = qs.filter(q => {
      const a = cur.answers[q.id];
      return a === undefined || a === null || a === '' || (Array.isArray(a) && !a.length);
    }).length;
    confirmDialog(
      'Xác nhận nộp bài',
      unanswered > 0
        ? `Bạn còn ${unanswered} câu chưa trả lời. Bạn vẫn chắc chắn muốn nộp bài ngay bây giờ?`
        : 'Bạn đã hoàn thành tất cả các câu hỏi. Xác nhận nộp bài?',
      () => submitStudentAttempt(false),
      false
    );
  }

  async function submitStudentAttempt(isAutoTimeout) {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (!cur) return;
    if (cur.countdownTimer) clearInterval(cur.countdownTimer);
    clearTimeout(cur.draftTimer);

    const payload = {
      attemptId: cur.attempt.id,
      attemptSecret: cur.attempt.attemptSecret,
      assignmentId: cur.assignmentId,
      classId: cur.classId,
      studentName: cur.student.fullName,
      title: cur.attempt.title,
      answers: JSON.parse(JSON.stringify(cur.answers)),
      clientSubmissionId: cur.clientSubmissionId
    };

    try {
      let result = null;
      if (isCloudConfigured()) {
        if (!navigator.onLine) throw new Error('Thiết bị đang mất kết nối mạng.');
        const sb = getSupabaseClient(false);
        const { data, error } = await sb.rpc('student_submit_attempt', {
          p_attempt_id: payload.attemptId,
          p_attempt_secret: payload.attemptSecret,
          p_answers: payload.answers,
          p_client_submission_id: payload.clientSubmissionId
        });
        if (error) throw error;
        if (!data || !data.ok) {
          showToast((data && data.error) || 'Không thể nộp bài.', 'error', 5000);
          return;
        }
        result = { ...data.result, title: payload.title };
        if (global.LuckySyncV2) await LuckySyncV2.removeFromOfflineQueue(payload.clientSubmissionId);
      } else {
        // Chế độ cục bộ
        const a = (DB.assignments || []).find(x => x.id === payload.assignmentId);
        const att = (DB.assignmentAttempts || []).find(t => t.id === payload.attemptId);
        if (!a || !att) throw new Error('Không tìm thấy phiên làm bài.');
        if (att.status !== 'submitted' && att.status !== 'late') {
          const isLate = Boolean(
            (a.dueAt && Date.now() > new Date(a.dueAt).getTime() + 60000) ||
            (a.timeLimitMin > 0 && Date.now() > new Date(att.startedAt).getTime() + a.timeLimitMin * 60000 + 60000)
          );
          if (isLate && !a.allowLate && !isAutoTimeout) {
            showToast('Đã quá hạn nộp bài và bài tập không cho phép nộp trễ.', 'error');
            return;
          }
          const g = gradeSnapshotLocal(att.questionSnapshot, payload.answers, a.trueFalseMode, a.shortAnswerTolerance);
          att.answers = payload.answers;
          att.itemResults = g.itemResults;
          att.autoScore = g.autoScore;
          att.totalScore = g.autoScore + (att.manualScore || 0);
          att.maxScore = g.maxScore;
          att.gradingStatus = g.hasEssay ? 'pending_manual' : 'auto';
          att.status = isLate ? 'late' : 'submitted';
          att.isLate = isLate;
          att.clientSubmissionId = payload.clientSubmissionId;
          att.submittedAt = new Date().toISOString();
          att.updatedAt = new Date().toISOString();
          await saveDB(false);
        }
        const showAns = a.showAnswersMode === 'after_submit' ||
          (a.showAnswersMode === 'after_close' && (a.status === 'closed' || (a.dueAt && Date.now() > new Date(a.dueAt).getTime())));
        result = {
          id: att.id, title: a.title, status: att.status, isLate: att.isLate,
          autoScore: att.autoScore, manualScore: att.manualScore, totalScore: att.totalScore, maxScore: att.maxScore,
          gradingStatus: att.gradingStatus, submittedAt: att.submittedAt,
          showAnswers: showAns,
          itemResults: showAns ? att.itemResults : [],
          questions: showAns ? att.questionSnapshot : stripAnswersLocal(att.questionSnapshot),
          answers: att.answers
        };
      }

      clearLocalDraftAnswers(payload.attemptId);
      saveStudentReceipt({
        attemptId: payload.attemptId,
        attemptSecret: payload.attemptSecret,
        assignmentId: payload.assignmentId,
        classId: payload.classId,
        title: payload.title,
        syncStatus: 'submitted',
        submittedAt: result.submittedAt
      });

      ASSIGN_UI.studentActiveAttempt = null;
      ASSIGN_UI.studentActiveResult = { ...result, syncStatus: 'submitted' };
      renderStudentClassroomView();
      showToast('Đã nộp bài thành công!', 'success');
    } catch (err) {
      // Mất mạng -> giữ bài làm an toàn trong hàng đợi IndexedDB để tự gửi lại
      if (global.LuckySyncV2) {
        await LuckySyncV2.enqueueOfflineSubmission(payload);
      }
      saveStudentReceipt({
        attemptId: payload.attemptId,
        attemptSecret: payload.attemptSecret,
        assignmentId: payload.assignmentId,
        classId: payload.classId,
        title: payload.title,
        syncStatus: 'pending',
        submittedAt: new Date().toISOString()
      });
      ASSIGN_UI.studentActiveAttempt = null;
      ASSIGN_UI.studentActiveResult = {
        id: payload.attemptId,
        title: payload.title,
        status: 'pending_retry',
        syncStatus: 'pending',
        errorMessage: err.message || 'Mất kết nối mạng',
        showAnswers: false,
        questions: [],
        answers: payload.answers
      };
      renderStudentClassroomView();
      showToast('Chưa gửi được bài — đã lưu an toàn trên máy và sẽ tự gửi lại khi có mạng!', 'warning', 6000);
    }
  }

  function exitQuiz() {
    const cur = ASSIGN_UI.studentActiveAttempt;
    if (cur && cur.countdownTimer) clearInterval(cur.countdownTimer);
    ASSIGN_UI.studentActiveAttempt = null;
    renderStudentClassroomView();
  }

  async function viewOwnSavedResult(attemptId, attemptSecret) {
    try {
      let result;
      if (isCloudConfigured()) {
        const sb = getSupabaseClient(false);
        const { data, error } = await sb.rpc('student_get_attempt_result', {
          p_attempt_id: attemptId,
          p_attempt_secret: attemptSecret
        });
        if (error) throw error;
        if (!data || !data.ok) throw new Error((data && data.error) || 'Không tìm thấy kết quả.');
        result = { ...data.result, syncStatus: data.result.status === 'in_progress' ? 'pending' : 'submitted' };
      } else {
        const att = (DB.assignmentAttempts || []).find(t => t.id === attemptId && t.attemptSecret === attemptSecret);
        if (!att) throw new Error('Không tìm thấy bài làm trên máy này.');
        const a = (DB.assignments || []).find(x => x.id === att.assignmentId);
        const showAns = att.status !== 'in_progress' && a && (
          a.showAnswersMode === 'after_submit' ||
          (a.showAnswersMode === 'after_close' && (a.status === 'closed' || (a.dueAt && Date.now() > new Date(a.dueAt).getTime())))
        );
        result = {
          id: att.id, title: a ? a.title : 'Bài tập', status: att.status, isLate: att.isLate,
          autoScore: att.autoScore, manualScore: att.manualScore, totalScore: att.totalScore, maxScore: att.maxScore,
          gradingStatus: att.gradingStatus, submittedAt: att.submittedAt, teacherFeedback: att.teacherFeedback || '',
          showAnswers: Boolean(showAns),
          itemResults: showAns ? att.itemResults : [],
          questions: showAns ? att.questionSnapshot : stripAnswersLocal(att.questionSnapshot),
          answers: att.answers,
          syncStatus: att.status === 'in_progress' ? 'pending' : 'submitted'
        };
      }
      ASSIGN_UI.studentActiveResult = result;
      renderStudentClassroomView();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      showToast('Không tải được kết quả: ' + err.message, 'error');
    }
  }

  function renderStudentResultHtml() {
    const r = ASSIGN_UI.studentActiveResult;
    if (!r) return '';
    const isPending = r.syncStatus === 'pending' || r.status === 'pending_retry';

    return `
      <div class="card mb-4" style="border-color:${isPending ? 'rgba(255,184,77,0.55)' : 'rgba(34,197,139,0.5)'};">
        <div class="flex items-center justify-between flex-wrap gap-2 mb-3">
          <div>
            <span class="badge ${isPending ? 'badge-warning' : 'badge-success'} mb-1">
              ${isPending ? 'Chưa gửi được' : (r.isLate ? 'Đã nộp (Nộp trễ)' : 'Đã nộp')}
            </span>
            <h2 style="margin:4px 0 0;font-size:22px;">${escapeHtml(r.title || 'Kết quả bài tập')}</h2>
          </div>
          <button class="btn btn-sm btn-outline" onclick="LuckyAssignmentsV2.closeStudentResult()">Quay lại lớp học</button>
        </div>

        ${isPending ? `
          <div style="padding:14px;border-radius:12px;background:rgba(255,184,77,0.12);border:1px solid rgba(255,184,77,0.45);color:#FFE2A8;margin-bottom:14px;">
            <strong>Bài làm đã được giữ an toàn trên máy của bạn!</strong><br/>
            Nguyên nhân tạm thời: ${escapeHtml(r.errorMessage || 'Mất kết nối mạng')}. Hệ thống sẽ <strong>tự động gửi lại</strong> khi có mạng và đảm bảo <strong>không tạo bài nộp trùng</strong>.
            <div class="mt-2"><button class="btn btn-sm btn-warning" onclick="LuckySyncV2.flushOfflineSubmissionQueue(true)">Thử gửi lại ngay</button></div>
          </div>
        ` : `
          <div class="grid grid-3 mb-3" style="gap:10px;">
            <div class="card" style="text-align:center;padding:14px;">
              <div class="text-sub" style="font-size:12.5px;">TỔNG ĐIỂM</div>
              <div class="mono-num text-cyan" style="font-size:32px;font-weight:800;">${r.totalScore}<span class="text-muted" style="font-size:16px;">/${r.maxScore}</span></div>
            </div>
            <div class="card" style="text-align:center;padding:14px;">
              <div class="text-sub" style="font-size:12.5px;">TỰ ĐỘNG / TỰ LUẬN</div>
              <div class="mono-num" style="font-size:22px;font-weight:700;">${r.autoScore} / ${r.manualScore}</div>
            </div>
            <div class="card" style="text-align:center;padding:14px;">
              <div class="text-sub" style="font-size:12.5px;">TRẠNG THÁI CHẤM</div>
              <div style="font-size:15px;font-weight:700;margin-top:6px;" class="${r.gradingStatus === 'pending_manual' ? 'text-warning' : 'text-success'}">
                ${r.gradingStatus === 'pending_manual' ? 'Chờ GV chấm tự luận' : 'Hoàn tất chấm'}
              </div>
            </div>
          </div>

          ${r.teacherFeedback ? `
            <div class="card mb-3" style="background:rgba(130,101,245,0.12);border-color:rgba(130,101,245,0.4);">
              <strong>Nhận xét của giáo viên:</strong>
              <p style="margin:6px 0 0;white-space:pre-line;">${escapeHtml(r.teacherFeedback)}</p>
            </div>
          ` : ''}

          ${r.showAnswers && Array.isArray(r.questions) && r.questions.length ? `
            <h3 style="margin:12px 0 10px;font-size:17px;">Đáp án &amp; xem lại bài làm</h3>
            <div style="display:grid;gap:10px;">
              ${r.questions.map((q, idx) => {
                const u = r.answers ? r.answers[q.id] : undefined;
                const ir = (r.itemResults || []).find(x => x.questionId === q.id);
                const uStr = q.qType === 'true_false'
                  ? (u && typeof u === 'object' ? Object.entries(u).map(([k, v]) => `${k}: ${v ? 'Đúng' : 'Sai'}`).join(', ') : '(Trống)')
                  : (Array.isArray(u) ? u.join(', ') : String(u ?? '(Trống)'));
                return `
                  <div style="padding:12px;border:1px solid var(--border);border-radius:10px;background:rgba(8,15,31,0.5);">
                    <div class="flex items-center justify-between gap-2 mb-1">
                      <strong>Câu ${idx + 1}</strong>
                      ${q.qType === 'essay'
                        ? '<span class="badge badge-purple">Tự luận</span>'
                        : `<span class="badge ${ir && ir.isCorrect ? 'badge-success' : 'badge-danger'}">${ir && ir.isCorrect ? 'Đúng' : 'Chưa đúng'} (${ir ? ir.earned : 0}/${q.points ?? 1}đ)</span>`
                      }
                    </div>
                    <div class="mb-1" style="font-size:14px;">${escapeHtml(q.content)}</div>
                    <div style="font-size:13px;" class="text-sub"><strong>Bạn trả lời:</strong> ${escapeHtml(uStr)}</div>
                    <div style="font-size:13px;" class="text-success"><strong>Đáp án đúng:</strong> ${escapeHtml(formatAnswerDisplay(q))}</div>
                    ${q.explanation ? `<div style="font-size:12.5px;" class="text-muted mt-1"><em>Giải thích:</em> ${escapeHtml(q.explanation)}</div>` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          ` : `
            <p class="text-sub" style="margin:0;font-size:13.5px;">Giáo viên hiện đang ẩn đáp án chi tiết cho bài tập này.</p>
          `}
        `}
      </div>
    `;
  }

  function closeStudentResult() {
    ASSIGN_UI.studentActiveResult = null;
    renderStudentClassroomView();
  }

  function onQueuedSubmissionSynced(entry, result) {
    saveStudentReceipt({
      attemptId: entry.attemptId,
      attemptSecret: entry.attemptSecret,
      assignmentId: entry.assignmentId,
      classId: entry.classId,
      title: entry.title,
      syncStatus: 'submitted',
      submittedAt: result ? result.submittedAt : new Date().toISOString()
    });
    if (ASSIGN_UI.studentActiveResult && ASSIGN_UI.studentActiveResult.id === entry.attemptId) {
      ASSIGN_UI.studentActiveResult = { ...result, title: entry.title, syncStatus: 'submitted' };
      if (RUNTIME.role === 'student' && RUNTIME.studentTab === 'classroom') renderStudentClassroomView();
    }
  }

  // ---------- Tra cứu điểm học sinh qua RPC (khi RLS bảng students/scores đã siết) ----------
  async function executeStudentLookupCloud(studentIdToPick = '') {
    const resArea = document.getElementById('stu-lookup-result-area');
    if (!STUDENT_STATE.classId) return showToast('Vui lòng chọn Trường, Khối và Lớp của bạn.', 'warning');
    if (!studentIdToPick && vnNorm(STUDENT_STATE.searchName).length < 2) {
      return showToast('Vui lòng nhập ít nhất 2 ký tự họ tên để tra cứu.', 'warning');
    }
    if (resArea) resArea.innerHTML = '<div class="empty-state"><p class="text-sub">Đang tra cứu hồ sơ...</p></div>';
    try {
      const sb = getSupabaseClient(false);
      const { data, error } = await sb.rpc('student_lookup_profile', {
        p_class_id: STUDENT_STATE.classId,
        p_name: STUDENT_STATE.searchName || '',
        p_student_id: studentIdToPick || ''
      });
      if (error) throw error;
      if (!data || !data.ok) {
        if (resArea) resArea.innerHTML = `<div class="empty-state"><p class="text-warning">${escapeHtml((data && data.error) || 'Không tra cứu được.')}</p></div>`;
        return;
      }
      if (data.status === 'not_found') {
        if (resArea) {
          resArea.innerHTML = `
            <div class="empty-state">
              <i data-lucide="user-x" style="width:36px;height:36px;color:var(--warning);margin-bottom:8px;"></i>
              <h3 style="margin:0 0 6px;">Không tìm thấy học sinh trong lớp này</h3>
              <p class="text-sub" style="margin:0;">Vui lòng kiểm tra lại họ tên hoặc lớp học.</p>
            </div>
          `;
          refreshIcons();
        }
        return;
      }
      if (data.status === 'multiple') {
        if (resArea) {
          resArea.innerHTML = `
            <div class="card">
              <h3 style="margin:0 0 10px;">Tìm thấy ${data.candidates.length} học sinh có tên tương tự — Vui lòng chọn đúng hồ sơ của bạn:</h3>
              <div class="grid grid-2" style="gap:10px;">
                ${data.candidates.map(st => `
                  <button class="btn btn-outline" style="justify-content:space-between;padding:14px;" onclick="LuckyAssignmentsV2.executeStudentLookupCloud('${st.id}')">
                    <span><strong>${escapeHtml(st.fullName)}</strong> ${st.group ? '· ' + escapeHtml(st.group) : ''}</span>
                    <span class="badge badge-cyan">${escapeHtml(st.codeHint || 'Chọn')}</span>
                  </button>
                `).join('')}
              </div>
            </div>
          `;
        }
        return;
      }

      // Đưa tạm hồ sơ duy nhất của chính em vào bộ nhớ phiên (KHÔNG tải cả lớp)
      STUDENT_STATE.cloudLookupProfile = data;
      DB.gameSessions = data.sessions || [];
      DB.scoreHistory = data.scores || [];
      renderPersonalScoreProfile(resArea, data.student);
    } catch (err) {
      if (resArea) resArea.innerHTML = `<div class="empty-state"><p class="text-danger">Lỗi tra cứu: ${escapeHtml(err.message)}</p></div>`;
    }
  }

  // Tự làm mới danh sách bài tập phía học sinh mỗi 8 giây khi đang mở không gian lớp (không làm gián đoạn khi đang làm bài hoặc mở modal)
  setInterval(async () => {
    if (
      typeof RUNTIME === 'undefined' ||
      RUNTIME.role !== 'student' ||
      RUNTIME.studentTab !== 'classroom' ||
      ASSIGN_UI.studentActiveAttempt ||
      ASSIGN_UI.studentActiveResult ||
      !isCloudConfigured() ||
      !STUDENT_STATE.classId
    ) return;
    const modal = document.getElementById('modal-dynamic');
    if (modal && !modal.classList.contains('hidden')) return;
    const prevJson = JSON.stringify(ASSIGN_UI.studentListCache[STUDENT_STATE.classId] || []);
    const nextList = await loadStudentAssignmentsForClass(STUDENT_STATE.classId);
    if (JSON.stringify(nextList || []) !== prevJson && !ASSIGN_UI.studentActiveAttempt && !ASSIGN_UI.studentActiveResult) {
      const m2 = document.getElementById('modal-dynamic');
      if (!m2 || m2.classList.contains('hidden')) renderStudentClassroomView();
    }
  }, 8000);

  global.LuckyAssignmentsV2 = {
    ASSIGN_UI,
    SUPPORTED_ALL_TYPES,
    BLOCKED_TYPES,
    renderTeacherAssignmentsView,
    setFilterStatus,
    setFilterClass,
    openEditorModal,
    renderEditorModal,
    openNewAssignmentWithFileImport,
    openFileImportModal,
    renderFileImportModal,
    setImportDefaultPoints,
    setImportSaveToBank,
    toggleImportItem,
    runFileImportAnalysis,
    commitImportedQuestions,
    updateDraft,
    toggleDraftClass,
    filterBankPicker,
    addQuestionFromBank,
    addInlineQuestion,
    editInlineQuestion,
    saveInlineQuestion,
    updateDraftQuestionPoints,
    removeDraftQuestion,
    saveEditor,
    changeStatus,
    duplicateAssignment,
    deleteAssignment,
    openStats,
    backToList,
    toggleLivePolling,
    fetchAssignmentStats,
    setStatsClass,
    openAttemptDetailModal,
    saveEssayGrades,
    exportStatsExcel,
    stopStatsPolling,
    loadStudentAssignmentsForClass,
    renderStudentOnlineAssignmentsHtml,
    refreshStudentList,
    openStudentVerifyModal,
    verifyStudent,
    setAnswer,
    toggleMultiAnswer,
    setTfAnswer,
    confirmSubmitAttempt,
    exitQuiz,
    viewOwnSavedResult,
    closeStudentResult,
    onQueuedSubmissionSynced,
    executeStudentLookupCloud
  };
})(window);
