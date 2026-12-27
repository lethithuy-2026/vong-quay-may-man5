/**
 * LUCKY CLASS - CẤU HÌNH KẾT NỐI SUPABASE DÙNG CHUNG CHO MỌI THIẾT BỊ
 * ------------------------------------------------------------------
 * Hướng dẫn nhanh:
 * 1. Đăng nhập Supabase -> Project Settings -> API.
 * 2. Copy "Project URL" dán vào supabaseUrl.
 * 3. Copy "anon" "public" key dán vào supabaseAnonKey.
 * 4. Đẩy file config.js này lên GitHub Pages cùng với index.html.
 *
 * CẢNH BÁO BẢO MẬT QUAN TRỌNG:
 * - TUYỆT ĐỐI KHÔNG dán khóa "service_role" / "secret" vào file này!
 * - Chỉ dùng khóa "anon" (public) kết hợp với Row Level Security (RLS)
 *   trong file supabase-migration-v2.sql.
 */
window.LUCKY_CLASS_CONFIG = {
  supabaseUrl: '',
  supabaseAnonKey: '',
  // Tùy chọn: đặt tên phiên bản cấu hình để dễ nhận biết khi triển khai
  configVersion: '2.0'
};
