# HƯỚNG DẪN TRIỂN KHAI & KHÔI PHỤC LUCKY CLASS V2
*(Dành cho giáo viên / người không chuyên kỹ thuật)*

Bản nâng cấp V2 bổ sung **Bài tập trực tuyến**, **làm bài trên điện thoại**, **thống kê trực tiếp mỗi 5 giây**, **đồng bộ an toàn đa thiết bị** và **bảo mật học sinh / giáo viên** — đồng thời **giữ nguyên toàn bộ dữ liệu cũ** (trường, lớp, học sinh, câu hỏi, điểm vòng quay, bài đăng, bài tập đính kèm cũ).

---

## 1. Danh sách tệp mới & tệp đã nâng cấp
- `index.html` — Giao diện chính (giữ nguyên toàn bộ vòng quay, ngân hàng câu hỏi, LUCKY AI, sao lưu JSON; bổ sung mục **Bài tập trực tuyến**, bắt đổi PIN mặc định `1402`, giới hạn nhập sai PIN).
- `config.js` — **File cấu hình Supabase dùng chung** cho cả máy tính giáo viên và điện thoại học sinh.
- `lucky-sync-v2.js` — Bộ đồng bộ an toàn: tự sao lưu trước nâng cấp, ghi từng bản ghi, xóa mềm (không hồi sinh dữ liệu đã xóa), tải phân trang (>1.000 dòng), hợp nhất xung đột và hàng đợi nộp bài khi mất mạng.
- `lucky-assignments-v2.js` — Chức năng giao bài (giáo viên), làm bài trực tuyến (học sinh), chấm tự luận và thống kê trực tiếp mỗi 5 giây.
- `supabase-migration-v2.sql` — File nâng cấp CSDL Supabase (**chỉ thêm bảng/cột/hàm**, không `DROP`, không `TRUNCATE`, không xóa dữ liệu, chạy lại nhiều lần không lỗi).

---

## 2. Quy trình nâng cấp AN TOÀN (làm đúng thứ tự)

### Bước 1: Sao lưu dữ liệu cũ (1 phút)
1. Mở trang web LUCKY CLASS hiện tại trên máy giáo viên.
2. Đăng nhập Giáo viên → vào **Cài đặt & Sao lưu** → nhấn **Xuất sao lưu (.json)**.
3. Cất file `.json` này vào Google Drive hoặc thư mục an toàn trên máy tính.

*(Ngoài ra, khi bạn mở bản V2 lần đầu, web cũng **tự động tạo thêm 1 bản sao lưu trước nâng cấp** trong trình duyệt và cho tải lại trong mục Cài đặt.)*

### Bước 2: Chạy file SQL nâng cấp trên Supabase (2 phút)
1. Đăng nhập vào [Supabase](https://supabase.com/) → chọn dự án LUCKY CLASS của bạn.
2. Ở menu bên trái, mở **SQL Editor** → bấm **New query**.
3. Nếu đây là **dự án mới tinh** chưa có bảng nào: chạy file `supabase-schema.sql` trước.
4. Nếu là **dự án cũ đã có dữ liệu** (hoặc vừa xong bước 3): mở file `supabase-migration-v2.sql`, copy toàn bộ nội dung dán vào SQL Editor rồi bấm **Run**.
5. Thấy thông báo **Success** là hoàn tất (chạy lại nhiều lần vẫn không lỗi, không mất dữ liệu cũ).

### Bước 3: Điền thông tin vào file `config.js` (2 phút)
1. Trong Supabase → vào **Project Settings** (biểu tượng bánh răng) → **API**.
2. Copy **Project URL** (dạng `https://xxxx.supabase.co`).
3. Copy **anon** **public** key (chuỗi dài bắt đầu bằng `eyJ...`).
   - **CẢNH BÁO QUAN TRỌNG:** **TUYỆT ĐỐI KHÔNG** copy khóa `service_role` / `secret`! Hệ thống V2 cũng sẽ tự phát hiện và chặn nếu dán nhầm.
4. Mở file `config.js` bằng Notepad/VS Code và dán vào:
   ```js
   window.LUCKY_CLASS_CONFIG = {
     supabaseUrl: 'https://xxxx.supabase.co',
     supabaseAnonKey: 'eyJ....anon_public_key...',
     configVersion: '2.0'
   };
   ```
5. Lưu file `config.js`.

### Bước 4: Đẩy mã lên GitHub Pages (2 phút)
Đưa đầy đủ các file sau lên cùng thư mục gốc repository GitHub Pages:
- `index.html`
- `config.js`
- `lucky-ai-engine.js`
- `lucky-sync-v2.js`
- `lucky-assignments-v2.js`

*(Không bắt buộc đưa file `.sql` lên repo công khai.)*

### Bước 5: Đăng nhập lần đầu & đổi mã PIN mặc định `1402`
1. Mở lại web trên máy giáo viên → nhấn **Đăng nhập Giáo viên**.
2. Nhập PIN cũ `1402` → hệ thống sẽ **bắt buộc bạn đổi sang mã PIN 4 chữ số mới** (không cho dùng lại `1402`).
3. Nếu nhập sai 5 lần liên tiếp, hệ thống sẽ **tạm khóa 5 phút** để chống dò PIN.
4. Khi kết nối Supabase lần đầu:
   - Nếu **Cloud đang rỗng**, dữ liệu cục bộ trên máy bạn sẽ được **giữ nguyên và đẩy lên Cloud**.
   - Nếu **cả máy và Cloud đều có dữ liệu**, web sẽ **hợp nhất theo mã ID** và mở hộp thoại hỏi bạn giữ bản nào nếu có xung đột.
5. Vào **Cài đặt & Sao lưu** để kiểm tra dòng **"Kiểm tra bảo toàn dữ liệu"**: số Trường, Khối, Lớp, Học sinh, Câu hỏi, Điểm vòng quay, Bài đăng cũ phải khớp với trước khi nâng cấp.

---

## 3. Hướng dẫn sử dụng Bài tập trực tuyến

### Dành cho Giáo viên
1. Vào mục **Bài tập trực tuyến** trên thanh menu trái → bấm **Tạo bài tập mới**.
2. Chọn lớp áp dụng (1 hoặc nhiều lớp), điền thời điểm mở, hạn nộp, thời lượng (phút), số lần làm, chọn chế độ hiện đáp án.
3. Tùy chọn chống làm hộ: nhập **Mã bài tập** và/hoặc tick **Yêu cầu mã học sinh** (có thể nhập mã học sinh ở mục *Danh sách học sinh* → *Sửa*).
4. Thêm câu hỏi theo **3 cách**:
   - **Nạp từ file** *(mới)*: bấm **Nạp đề từ file** (Word `.docx`, PDF, Excel `.xlsx`/`.xls`, PowerPoint `.pptx`, CSV, TXT hoặc Ảnh; có thể kèm file đáp án rời hoặc dán trực tiếp). Hệ thống tự bóc tách, ghép đáp án, cho xem trước & chọn câu, tùy chọn đồng thời lưu vào Ngân hàng câu hỏi.
   - **Chọn từ Ngân hàng câu hỏi** có sẵn.
   - **Soạn thủ công** từng câu ngay trong bài tập.
   - **Tự động chấm**: Trắc nghiệm 1 đáp án, Trắc nghiệm nhiều đáp án, Đúng/Sai, Trả lời ngắn.
   - **Giáo viên chấm tay**: Tự luận.
   - Các dạng *Nối cột, Sắp xếp, Điền khuyết* sẽ bị chặn rõ ràng để tránh chấm sai.
5. Bấm **Lưu nháp** hoặc **Lưu & Giao bài**.
   - Khi đã có học sinh nộp bài, nếu sửa câu hỏi hệ thống tự tăng phiên bản (`v2`, `v3`...) và **giữ nguyên bản chụp đề cũ** cho các bài đã nộp.
6. Bấm **Thống kê trực tiếp** để theo dõi số học sinh chưa làm, đang làm, đã nộp, nộp trễ, điểm trung bình, biểu đồ phân bố điểm, câu sai nhiều nhất, xem/chấm bài tự luận từng em và **Xuất Excel**. Số liệu tự làm mới mỗi **5 giây**.
7. *Lưu ý:* Điểm bài tập **lưu riêng**, không tự cộng vào điểm vòng quay. Các bài tập đính kèm cũ trong *Không gian học tập* vẫn hiển thị bình thường.

### Dành cho Học sinh (điện thoại / máy tính)
1. Mở link web lớp học → vào **Không gian học tập lớp** → chọn đúng Trường, Khối, Lớp.
2. Tại mục **Bài tập trực tuyến** (hoặc tab **Bài tập**), nhấn **Làm bài ngay**.
3. Nhập **họ tên đầy đủ** (không phân biệt hoa/thường hay dấu). Nếu lớp có bạn trùng tên, chọn đúng theo **Tổ** hoặc nhập **Mã học sinh**.
   - Nếu không tìm thấy tên trong danh sách lớp, học sinh cần kiểm tra lại chính tả hoặc lớp học (hệ thống không tự tạo học sinh mới).
4. Làm bài và nhấn **NỘP BÀI** → xác nhận trước khi nộp.
   - Nếu đang mất mạng: web giữ nguyên bài làm trên máy, hiện trạng thái **"Chưa gửi được"** và sẽ **tự gửi lại khi có mạng** (không tạo bài nộp trùng).

---

## 4. Hướng dẫn KHÔI PHỤC khi gặp sự cố

| Tình huống | Cách khôi phục |
| :--- | :--- |
| **Muốn quay lại dữ liệu trước khi nâng cấp** | Vào **Cài đặt & Sao lưu** → nhấn **Khôi phục bản trước nâng cấp** (hoặc **Phục hồi (.json)** bằng file đã tải ở Bước 1). |
| **Cảnh báo đỏ "Chặn service_role"** | Bạn đã dán nhầm khóa bí mật `service_role`. Hãy vào Supabase → Project Settings → API → đổi sang khóa **anon public** trong `config.js`. |
| **Lỗi "Chưa chạy file supabase-migration-v2.sql"** | Mở Supabase SQL Editor và chạy toàn bộ file `supabase-migration-v2.sql`. Không mất dữ liệu. |
| **Học sinh không thấy bài tập mới** | Kiểm tra: (1) Đã điền đúng `config.js` chưa? (2) Trạng thái bài tập là **Đang mở** (không phải *Nháp*)? (3) Đã tick đúng lớp của học sinh chưa? |
| **Học sinh bị "Chưa gửi được" khi nộp bài** | Bảo học sinh **không xóa dữ liệu trình duyệt**, chỉ cần bật lại Wi-Fi/4G và mở lại trang web (hoặc nhấn **Thử gửi lại**) — bài sẽ tự đồng bộ lên máy giáo viên. |
| **Quên mã PIN giáo viên đã đổi** | Vào Supabase SQL Editor chạy: `update public.teacher_auth set pin_hash = crypt('1402', gen_salt('bf')), must_change_pin = true, failed_attempts = 0, locked_until = null where id = 1;` rồi đăng nhập lại bằng `1402` để đổi PIN mới. |
| **File đính kèm cũ trong Không gian học tập > 400KB** | Mã cũ chỉ đẩy trực tiếp ảnh/file base64 < 400KB lên bảng `class_posts`. Với file lớn hơn, hãy giữ bản gốc hoặc tải lại qua Supabase Storage. |
