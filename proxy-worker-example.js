/**
 * LUCKY AI ENGINE - SECURE HYBRID AI PROXY WORKER (Cloudflare Worker)
 * --------------------------------------------------------------------
 * Hỗ trợ định tuyến đa mô hình (Gemini / OpenAI) cho:
 * 1. action = "analyze_syllabus": Multi-Agent phân tích ngữ nghĩa đề cương & đối chiếu đáp án
 * 2. action = "ocr_vision": OCR & đọc công thức Toán/Lý/Hóa từ ảnh hoặc PDF scan
 * 3. action = "grade_essay": Đánh giá bài tự luận theo rubric (đề xuất điểm để GV xác nhận)
 *
 * Bảo mật:
 * - API Key lưu hoàn toàn trong Worker Secrets (GEMINI_API_KEY / OPENAI_API_KEY).
 * - Không bao giờ nhúng API Key vào mã nguồn GitHub Pages.
 * - Hỗ trợ fallback tự động nếu provider/model chính gặp lỗi hoặc timeout.
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Teacher-Token",
};

const MAX_TEXT_CHARS = 45000;
const DEFAULT_TIMEOUT_MS = 28000;

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8" },
  });
}

function safeParseJson(rawText) {
  if (!rawText || typeof rawText !== "string") return null;
  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function callWithTimeout(url, options, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function invokeGemini({ apiKey, model, systemPrompt, userPrompt, imageBase64 = null, imageMime = "image/png", timeoutMs }) {
  const parts = [{ text: userPrompt }];
  if (imageBase64) {
    parts.push({
      inlineData: {
        mimeType: imageMime,
        data: imageBase64.replace(/^data:[^;]+;base64,/, ""),
      },
    });
  }
  const resp = await callWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
        },
      }),
    },
    timeoutMs
  );
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Gemini HTTP ${resp.status}`);
  }
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  return { raw, parsed: safeParseJson(raw), provider: "gemini", model };
}

async function invokeOpenAI({ apiKey, model, systemPrompt, userPrompt, imageBase64 = null, imageMime = "image/png", timeoutMs }) {
  const userContent = imageBase64
    ? [
        { type: "text", text: userPrompt },
        { type: "image_url", image_url: { url: imageBase64.startsWith("data:") ? imageBase64 : `data:${imageMime};base64,${imageBase64}` } },
      ]
    : userPrompt;

  const resp = await callWithTimeout(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
      }),
    },
    timeoutMs
  );
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(data?.error?.message || `OpenAI HTTP ${resp.status}`);
  }
  const raw = data?.choices?.[0]?.message?.content || "{}";
  return { raw, parsed: safeParseJson(raw), provider: "openai", model };
}

async function routeModelCall(env, routing, prompts) {
  const { provider = "auto", model = "", fallback = true, timeoutMs = DEFAULT_TIMEOUT_MS } = routing;
  const geminiKey = env.GEMINI_API_KEY;
  const openaiKey = env.OPENAI_API_KEY;

  const attempts = [];
  if (provider === "openai" && openaiKey) {
    attempts.push({ fn: invokeOpenAI, key: openaiKey, model: model || env.OPENAI_MODEL || "gpt-4o-mini" });
    if (fallback && geminiKey) attempts.push({ fn: invokeGemini, key: geminiKey, model: env.GEMINI_MODEL || "gemini-2.5-flash" });
  } else if (geminiKey) {
    attempts.push({ fn: invokeGemini, key: geminiKey, model: model || env.GEMINI_MODEL || "gemini-2.5-flash" });
    if (fallback && openaiKey) attempts.push({ fn: invokeOpenAI, key: openaiKey, model: env.OPENAI_MODEL || "gpt-4o-mini" });
  } else if (openaiKey) {
    attempts.push({ fn: invokeOpenAI, key: openaiKey, model: model || env.OPENAI_MODEL || "gpt-4o-mini" });
  }

  if (!attempts.length) {
    throw new Error("Chưa cấu hình GEMINI_API_KEY hoặc OPENAI_API_KEY trong Worker Secrets.");
  }

  const errors = [];
  for (const att of attempts) {
    try {
      const result = await att.fn({
        apiKey: att.key,
        model: att.model,
        systemPrompt: prompts.systemPrompt,
        userPrompt: prompts.userPrompt,
        imageBase64: prompts.imageBase64 || null,
        imageMime: prompts.imageMime || "image/png",
        timeoutMs,
      });
      if (!result.parsed) throw new Error("Mô hình trả về JSON không hợp lệ.");
      return { ...result, errors };
    } catch (err) {
      errors.push(`${att.model}: ${err.message}`);
    }
  }
  throw new Error(`Tất cả mô hình đều thất bại: ${errors.join(" | ")}`);
}

const SYLLABUS_SYSTEM_PROMPT = `Bạn là LUCKY AI ENGINE (Multi-Agent Academic Document Intelligence):
- AGENT 01-02 (Document & Structure): Xây dựng cây cấu trúc Chương/Phần -> Câu hỏi -> Câu dẫn/Phương án/Ý phụ.
- AGENT 03-05 (Classifier, Answer Detector & Semantic Matcher): Phân loại câu hỏi và đối chiếu đáp án theo ngữ nghĩa (kể cả khi thứ tự câu trong file đáp án bị đảo).
- AGENT 06-08 (Subject Expert & Validation Auditor): Bảo toàn công thức Toán/Lý/Hóa (chỉ số dưới/trên), phát hiện thiếu đáp án, mâu thuẫn, trùng lặp.

NGUYÊN TẮC BẮT BUỘC:
1. KHÔNG coi tiêu đề PHẦN I, PHẦN II, Chương, Bài là câu hỏi.
2. KHÔNG tách các phương án A, B, C, D thành câu hỏi riêng.
3. KHÔNG tách các ý a), b), c), d) của câu Đúng/Sai thành câu hỏi độc lập; gom vào "statements".
4. KHÔNG tự bịa câu hỏi hoặc bịa đáp án. Nếu không có đáp án chắc chắn, đặt answer = null và warnings chứa "missing_answer".
5. Trả về đúng JSON schema sau:
{
  "detected_subject": "Toán học | Vật lí | Hóa học | Sinh học | Ngữ văn | Lịch sử | Địa lí | Tin học | Chung",
  "questions": [
    {
      "source_num": 1,
      "question_type": "single | multiple | true_false | short_answer | essay | matching | ordering | fill_blank",
      "subject": "tên môn học",
      "chapter": "tên phần hoặc chương",
      "topic": "chủ đề nếu suy luận được",
      "question_content": "nội dung câu hỏi đầy đủ, giữ nguyên chỉ số/công thức",
      "options": ["lựa chọn A", "lựa chọn B", "lựa chọn C", "lựa chọn D"],
      "statements": [{"label":"a","content":"...","answer":true}],
      "answer": "A" hoặc ["A","C"] hoặc ["đáp án 1","đáp án 2"] hoặc {"a":true,"b":false} hoặc null,
      "accepted_answers": ["biến thể đáp án tương đương nếu là trả lời ngắn"],
      "explanation": "lời giải trong tài liệu nếu có",
      "difficulty": "easy | medium | hard",
      "confidence": {"content": 0.95, "classification": 0.95, "answer_matching": 0.9, "structure": 0.95},
      "evidence": "trích đoạn ngắn từ tài liệu nguồn chứng minh",
      "warnings": []
    }
  ]
}`;

const ESSAY_SYSTEM_PROMPT = `Bạn là chuyên gia sư phạm chấm bài tự luận theo Rubric cho giáo viên phổ thông.
Hãy đánh giá câu trả lời của học sinh dựa trên câu hỏi và đáp án tham khảo/rubric của giáo viên.
KHÔNG tự ý chốt điểm thay giáo viên; chỉ đề xuất điểm và phân tích minh bạch để giáo viên xác nhận.
Trả về JSON:
{
  "suggested_score": 8.0,
  "max_score": 10,
  "criteria_breakdown": [{"criterion": "Ý chính", "met": true, "note": "..."}],
  "strengths": ["Điểm mạnh 1"],
  "missing_points": ["Ý còn thiếu 1"],
  "feedback": "Nhận xét sư phạm tích cực, ngắn gọn bằng tiếng Việt"
}`;

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    try {
      const body = await request.json();
      const action = body.action || "analyze_syllabus";
      const routing = {
        provider: body.provider || "auto",
        model: body.model || "",
        fallback: body.fallback !== false,
        timeoutMs: Math.min(45000, Math.max(5000, Number(body.timeoutMs || DEFAULT_TIMEOUT_MS))),
      };

      if (action === "ocr_vision") {
        if (!body.imageBase64) return jsonResponse({ error: "Thiếu dữ liệu ảnh (imageBase64)" }, 400);
        const result = await routeModelCall(env, routing, {
          systemPrompt: `Bạn là OCR Vision Engineer chuyên trích xuất tài liệu giáo dục Việt Nam có công thức Toán/Lý/Hóa và bảng biểu.
Hãy trích xuất toàn bộ văn bản trung thực, giữ nguyên thứ tự PHẦN, Câu, A/B/C/D, a/b/c/d và ký hiệu toán/hóa.
Trả về JSON: {"text": "văn bản trích xuất đầy đủ", "has_formulas": true, "warnings": []}`,
          userPrompt: "Trích xuất nguyên văn nội dung tài liệu học tập từ hình ảnh này dưới dạng JSON.",
          imageBase64: body.imageBase64,
          imageMime: body.imageMime || "image/png",
        });
        return jsonResponse({ ...result.parsed, _meta: { provider: result.provider, model: result.model } });
      }

      if (action === "grade_essay") {
        const { questionContent, rubricOrReference, studentAnswer, maxScore = 10 } = body;
        if (!questionContent || !studentAnswer) {
          return jsonResponse({ error: "Thiếu nội dung câu hỏi hoặc câu trả lời học sinh." }, 400);
        }
        const result = await routeModelCall(env, routing, {
          systemPrompt: ESSAY_SYSTEM_PROMPT,
          userPrompt: `Thang điểm tối đa: ${maxScore}\n\nCÂU HỎI:\n${questionContent}\n\nĐÁP ÁN THAM KHẢO / RUBRIC CỦA GIÁO VIÊN:\n${rubricOrReference || "(Không cung cấp rubric chi tiết, đánh giá theo chuẩn kiến thức phổ thông)"}\n\nCÂU TRẢ LỜI CỦA HỌC SINH:\n${studentAnswer}`,
        });
        return jsonResponse({
          ...result.parsed,
          teacher_confirmation_required: true,
          _meta: { provider: result.provider, model: result.model },
        });
      }

      // Default: analyze_syllabus
      const { text, answerText = "", subject = "Chung", chunkIndex = 0, totalChunks = 1 } = body;
      if (!text || typeof text !== "string") {
        return jsonResponse({ error: "Thiếu nội dung đề cương (text)" }, 400);
      }

      const userPrompt = `Môn học gợi ý: ${subject} (Đoạn ${chunkIndex + 1}/${totalChunks})\n\n--- ĐỀ CƯƠNG ---\n${text.slice(0, MAX_TEXT_CHARS)}\n\n--- FILE ĐÁP ÁN RIÊNG (NẾU CÓ) ---\n${String(answerText).slice(0, 18000)}`;
      const result = await routeModelCall(env, routing, {
        systemPrompt: SYLLABUS_SYSTEM_PROMPT,
        userPrompt,
      });

      return jsonResponse({
        ...result.parsed,
        _meta: { provider: result.provider, model: result.model, fallbackErrors: result.errors },
      });
    } catch (err) {
      return jsonResponse({ error: err.message || "Lỗi máy chủ AI Proxy" }, 500);
    }
  },
};
