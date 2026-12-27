# BÁO CÁO KIỂM TOÁN LỖI & KIỂM ĐỊNH CHẤT LƯỢNG – LUCKY AI ENGINE 2.0

- **Phiên bản:** LUCKY AI ENGINE 2.0 (*Deep Document Understanding · Question Reconstruction · 5-Layer Global Answer Alignment*)
- **Thời gian kiểm thử trên Chromium V8:** `2026-12-27T05:58:45Z` (chạy trực tiếp bằng `LuckyAIEngine.runLuckyAIBenchmarkSuite()`)

---

## I. BÁO CÁO PHÂN TÍCH LỖI TRƯỚC & SAU NÂNG CẤP

| Vấn đề | Nguyên nhân gốc ở phiên bản cũ (v1.0) | Giải pháp kiến trúc ở LUCKY AI 2.0 |
|---|---|---|
| **1. Tách sai câu hỏi, câu phụ, phương án & tiêu đề** | Đọc file thành văn bản thuần (`text`), dùng `line.match` đơn tuyến, không có cây cấu trúc tài liệu (`Document -> Section -> Question -> SubItems`), không tách 2 câu cùng 1 dòng và dễ nhầm ý phụ `a) b)` của câu tự luận thành câu Đúng/Sai. | Chuyển sang **Document Structure First**: `extractDocxDeep` giữ paragraph/table/pagebreak/OMML/subscript/red-text; `reconstructQuestionsFromDoc` xây cây `docTree` phân cấp, loại lời giới thiệu trước `Câu 1`, tách an toàn nhiều câu trên 1 dòng, gom đúng câu dài nhiều dòng/nhiều trang, và phân biệt `a) b)` của Tự luận với `a) b)` của Đúng/Sai. |
| **2. Trùng số thứ tự câu giữa các Phần** | Chỉ lưu `sourceNum: 1` mà không có khóa định danh tổ hợp (`Composite Question Identity`), nên khi `PHẦN I - Câu 1`, `PHẦN II - Câu 1`, `PHẦN III - Câu 1` cùng xuất hiện thì thuật toán ghép đáp án dễ nhầm lẫn. | Tạo **Composite Question Identity** (`P1-Q001`, `P2-Q001`, `P3-Q001`) gắn `docId + sectionId + sectionIndex + sourceNum + qType + sourceLineStart..End`. |
| **3. Ghép sai hoặc bỏ sót đáp án từ file riêng** | Ghép trực tiếp đáp án vào câu hỏi ngay khi quét từng dòng (`applyAnswerKeyToQuestions`), không tạo thực thể đáp án độc lập, không có cơ chế từ chối khi mơ hồ. | Tách thành **2 pha độc lập**: (1) `extractAnswerRecordsFromBlocks` & `extractAnswerRecordsFromExcel` tạo `AnswerRecord` độc lập (kể cả đáp án không ghi số câu, chuỗi `Đ - S - S - Đ`, hoặc Excel 4 cột `Phần/Câu/Ý/Đáp án`); (2) **5-Layer Global Alignment** tính điểm bằng chứng toàn cục, lưu `reasons` + `sourceRef`, phát hiện `CONFLICT`, và **từ chối tự ghép (`AMBIGUOUS`)** khi file đáp án thiếu tên phần mà đề có nhiều câu trùng số. |
| **4. Thiếu công cụ kiểm soát trực quan & lưu sửa lỗi** | Xem 2 cột chỉ duyệt danh sách câu, chưa kéo thả ghép lại đáp án hay lưu lịch sử giáo viên sửa. | Xây dựng **3-Column Question & Answer Mapping Center** (Câu hỏi ↔ Answer Records kéo thả ↔ Chi tiết Bằng chứng & Đối chiếu nguồn song song) + **Teacher Correction Feedback Engine**. |

---

## II. KẾT QUẢ KIỂM ĐỊNH 8 CHỈ SỐ ĐỘC LẬP (20 BỘ KỊCH BẢN)

*Lưu ý minh bạch về phạm vi: Bộ 20 ca kiểm thử (`getBenchmarkCases20()`) kiểm tra trực tiếp trên 20 tài liệu mẫu tổng hợp (gồm cả Word style highlight, bảng Excel đáp án 4 cột, đáp án đảo thứ tự, xung đột, và từ chối mơ hồ) trong môi trường trình duyệt Chromium; kết quả không bao gồm tác vụ gọi mạng Remote LLM Proxy hoặc ảnh scan nhiễu thực tế ngoài phòng học.*

| Chỉ số đo lường độc lập | Kết quả đo (20 Cases) |
|---|---:|
| 1. Question Segmentation Accuracy (Độ chính xác tách câu hỏi) | **100%** (20/20) |
| 2. Question Structure Accuracy (Độ chính xác bảo toàn cấu trúc) | **100%** (20/20) |
| 3. Question Type Accuracy (Độ chính xác phân loại dạng câu) | **100%** (20/20) |
| 4. Answer Extraction Accuracy (Độ chính xác trích xuất Answer Record) | **100%** (20/20) |
| 5. Answer Mapping Accuracy (Độ chính xác ghép & từ chối mơ hồ đúng lúc) | **100%** (20/20) |
| 6. Unmatched Answer Detection (Phát hiện đáp án dư không câu hỏi) | **100%** (20/20) |
| 7. Conflict & Ambiguity Detection (Phát hiện xung đột & mơ hồ) | **100%** (20/20) |
| 8. Source Traceability (Truy xuất bằng chứng & vị trí nguồn) | **100%** (20/20) |

---

## III. CHI TIẾT 20 CA KIỂM THỬ

| Mã | Kịch bản kiểm thử | Kết quả |
|---|---|---|
| T01 | Word chuẩn 3 phần (`PHẦN I. TRẮC NGHIỆM`) | ĐẠT (1/1 câu) |
| T02 | Word không tiêu đề rõ ràng (`1.`, `2.`) | ĐẠT (2/2 câu) |
| T03 | Nhiều phần + 2 câu nằm trên cùng một dòng | ĐẠT (3/3 câu) |
| T04 | Nhiều phần đều có `Câu 1` (`P1-Q001`, `P2-Q001`, `P3-Q001`) + file đáp án ghi rõ Phần | ĐẠT (3/3 câu) |
| T05 | Câu hỏi xuống nhiều dòng + ý `a) b)` tự luận vật lí | ĐẠT (1/1 câu) |
| T06 | Câu hỏi chia sang nhiều trang (bỏ `Trang 1/2`, `Trang 2/2`) | ĐẠT (1/1 câu) |
| T07 | Đáp án ở cuối cùng file (tách bảng đáp án tự động) | ĐẠT (2/2 câu) |
| T08 | File đáp án rời bị đảo thứ tự (`Câu 4, Câu 2, Câu 1, Câu 3`) | ĐẠT (4/4 câu) |
| T09 | Đáp án màu đỏ / highlight trong Word | ĐẠT (1/1 câu) |
| T10 | File đáp án dạng bảng Excel (`Phần \| Câu \| Ý \| Đáp án`) | ĐẠT (2/2 câu) |
| T11 | **Từ chối ghép khi MƠ HỒ** (2 phần cùng `Câu 1`, file đáp án thiếu tên Phần) | ĐẠT (`AMBIGUOUS`, `answer = null`) |
| T12 | Câu Đúng/Sai dạng chuỗi `"1. Đ - S - S - Đ"` | ĐẠT (1/1 câu) |
| T13 | Đáp án viết bằng lời (không nhầm thành câu hỏi mới) | ĐẠT (1/1 câu) |
| T14 | Đề Toán công thức lũy thừa & phân số tương đương (`3/2` = `1,5`) | ĐẠT (1/1 câu) |
| T15 | Đề Hóa học bảo toàn chỉ số dưới `H₂SO₄` | ĐẠT (1/1 câu) |
| T16 | Đề Vật lí có đơn vị `m/s` (`20m/s` = `20 m/s`) | ĐẠT (1/1 câu) |
| T17 | Đề có bảng biểu & số liệu | ĐẠT (1/1 câu) |
| T18 | Phát hiện **XUNG ĐỘT** đáp án giữa 2 nguồn (`B` vs `C`) | ĐẠT (`CONFLICT`) |
| T19 | Phát hiện **Đáp án dư** không có câu hỏi (`Câu 99: D`) | ĐẠT (`unmatchedAnswers = 1`) |
| T20 | Phát hiện câu trùng lặp & nhảy số câu (`Câu 1` → `Câu 3`) | ĐẠT (2/2 câu) |
