# HƯỚNG DẪN TRIỂN KHAI & VẬN HÀNH LUCKY CLASS + LUCKY AI ENGINE 2.0

**LUCKY CLASS** tích hợp **LUCKY AI ENGINE 2.0** (*Document Structure First – Semantic Analysis Second*), hỗ trợ chạy trực tiếp trên **GitHub Pages** kết hợp với **Supabase** (đồng bộ đa thiết bị) và **Cloudflare Worker AI Proxy** (bảo mật API Key).

---

## 1. Cấu trúc tệp bàn giao

- `index.html` — Ứng dụng LUCKY CLASS hoàn chỉnh (Trang chủ, Khu vực Giáo viên, Cổng Học sinh, Vòng quay may mắn, Không gian học tập lớp, Thống kê & Báo cáo, **LUCKY AI Document Intelligence Center** & **3-Column Question-Answer Mapping Center**).
- `lucky-ai-engine.js` — Bộ máy **LUCKY AI ENGINE 2.0** gồm:
  - **Module 1 (Document Parser):** Đọc cấu trúc DOCX (paragraph, bảng, ngắt trang, OMML, chỉ số trên/dưới `H₂SO₄`/`x²`, chữ đỏ/highlight/gạch chân), PDF (tọa độ & OCR scan), PPTX (slide XML), Excel/CSV/TXT, Ảnh.
  - **Module 2 & 3 (Question Reconstruction & Classification):** Tạo cây `Tài liệu → Phần/Chương → Câu hỏi` với **Composite Question Identity** (`P1-Q001`, `P2-Q001`...), giữ câu hỏi chia nhiều dòng/trang, tách 2 câu cùng dòng, không tách phương án `A/B/C/D` hay ý `a/b/c/d` thành câu độc lập.
  - **Module 4 (Answer Extraction Engine):** Tạo các **Answer Record** độc lập từ đáp án trực tiếp, chữ màu đỏ, bảng đáp án cuối đề, file đáp án rời (kể cả đáp án đảo thứ tự, chuỗi `Đ - S - S - Đ`, hay bảng Excel `Phần | Câu | Ý | Đáp án`).
  - **Module 5 (5-Layer Global Answer Alignment):** Ghép cặp tối ưu toàn cục theo cấu trúc phần + số câu + loại câu + ngữ nghĩa, lưu **bằng chứng ghép**, phát hiện **xung đột (`CONFLICT`)**, và **từ chối tự ghép (`AMBIGUOUS`)** khi thiếu căn cứ.
  - **Module 6 (Validation Auditor & 20-Case Benchmark):** Kiểm định 8 chỉ số độc lập trên 20 kịch bản thực tế.
- `proxy-worker-example.js` — Cloudflare Worker AI Proxy hỗ trợ `analyze_syllabus`, `ocr_vision`, `grade_essay` (Rubric tự luận) với fallback đa mô hình Gemini / OpenAI.
- `supabase-schema.sql` — Schema Supabase, PIN `bcrypt`, RLS phân quyền theo lớp và `class_id` cho ngân hàng câu hỏi.
- `AI-QUALITY-REPORT.md` — Báo cáo kiểm toán lỗi trước/sau nâng cấp và kết quả đo 8 chỉ số trên 20 ca kiểm thử.

---

## 2. Quy trình nạp đề cương & ghép đáp án (LUCKY AI 2.0)

1. Đăng nhập Giáo viên (PIN mặc định `1402`) → mở **LUCKY AI Center** trên thanh điều hướng.
2. Tại tab **1. Nạp & Phân tích tài liệu**:
   - Chọn 1 hoặc nhiều file Đề cương (`.docx`, `.pdf`, `.pptx`, `.xlsx`, ảnh) và/hoặc dán trực tiếp nội dung.
   - Chọn 1 hoặc nhiều file Đáp án rời (hoặc dán vào ô Đáp án rời) nếu đáp án nằm tách riêng.
   - Chọn lớp áp dụng (hoặc *Dùng chung tất cả các lớp*) rồi nhấn **Tái cấu trúc & Đối chiếu Đáp án**.
3. Tại tab **2. Question & Answer Mapping Center** (3 cột):
   - **Cột 1 (Ngân hàng câu hỏi):** Xem danh sách câu hỏi kèm mã định danh tổ hợp (`P1-Q001`, `P2-Q001`) và trạng thái ghép.
   - **Cột 2 (Ngân hàng đáp án):** Xem các `Answer Record` độc lập; có thể **kéo thả** một đáp án sang câu hỏi ở Cột 1 hoặc bấm **Ghép vào câu đang chọn**.
   - **Cột 3 (Chi tiết ghép & Đối chiếu nguồn):** Xem bằng chứng ghép, độ tin cậy 4 chiều, cảnh báo xung đột/mơ hồ, chọn ứng viên khi mơ hồ, Gộp/Tách/Sửa câu hỏi và đối chiếu song song 2 khung văn bản nguồn câu hỏi & nguồn đáp án.
   - Bấm **Xác nhận cặp đủ bằng chứng** (chỉ xác nhận tự động những cặp có đủ căn cứ) hoặc **Xác nhận câu** từng câu, sau đó bấm **Đưa vào Ngân hàng**.
4. Tại tab **3. Mô hình AI & Teacher Feedback**: Cấu hình AI Proxy và theo dõi toàn bộ lịch sử giáo viên chỉnh sửa/ghép lại.
5. Tại tab **4. Kiểm định 20 Cases (8 Chỉ số)**: Nhấn **Chạy kiểm định 20 Cases** để kiểm tra trực tiếp 8 chỉ số chất lượng của AI Engine.
