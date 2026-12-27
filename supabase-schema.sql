-- ============================================================================
-- LUCKY CLASS - SUPABASE DATABASE SCHEMA & ROW LEVEL SECURITY (RLS)
-- Chạy toàn bộ file này trong Supabase SQL Editor để thiết lập CSDL đồng bộ
-- đa thiết bị và bảo mật phân quyền Giáo viên / Học sinh.
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. Bảng cấu hình bảo mật giáo viên (lưu hash mã PIN, không lưu plaintext)
create table if not exists public.teacher_auth (
  id int primary key default 1 check (id = 1),
  pin_hash text not null,
  updated_at timestamptz not null default now()
);

-- Khởi tạo mã PIN mặc định 1402 (đã băm bằng bcrypt).
-- Giáo viên có thể đổi mã PIN trực tiếp từ giao diện Cài đặt sau khi đăng nhập.
insert into public.teacher_auth (id, pin_hash)
values (1, crypt('1402', gen_salt('bf')))
on conflict (id) do nothing;

-- Bảng phiên đăng nhập giáo viên (token ngắn hạn xác thực phía server)
create table if not exists public.teacher_sessions (
  token uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);

-- 2. Cấu trúc Trường -> Khối -> Lớp -> Học sinh
create table if not exists public.schools (
  id text primary key,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.grades (
  id text primary key,
  school_id text not null references public.schools(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.classes (
  id text primary key,
  school_id text not null references public.schools(id) on delete cascade,
  grade_id text not null references public.grades(id) on delete cascade,
  name text not null,
  description text default '',
  accent_color text default '#2878F0',
  created_at timestamptz not null default now()
);

create table if not exists public.students (
  id text primary key,
  school_id text not null references public.schools(id) on delete cascade,
  grade_id text not null references public.grades(id) on delete cascade,
  class_id text not null references public.classes(id) on delete cascade,
  full_name text not null,
  student_code text default '',
  group_name text default '',
  note text default '',
  status text not null default 'active' check (status in ('active', 'absent', 'inactive')),
  created_at timestamptz not null default now()
);

-- 3. Ngân hàng câu hỏi
create table if not exists public.questions (
  id text primary key,
  class_id text default '',
  deck_name text default 'Mặc định',
  subject text default 'Chung',
  chapter text default '',
  topic text default '',
  q_type text not null check (q_type in ('single','multiple','true_false','short_answer','essay','matching','ordering','fill_blank')),
  difficulty text not null default 'medium' check (difficulty in ('easy','medium','hard')),
  content text not null,
  options jsonb default '[]'::jsonb,
  sub_items jsonb default '[]'::jsonb,
  answer jsonb default 'null'::jsonb,
  explanation text default '',
  confidence text not null default 'confirmed' check (confidence in ('confirmed','needs_review','missing_answer','duplicate_suspect')),
  confirmed boolean not null default true,
  edited_by_teacher boolean not null default false,
  created_at timestamptz not null default now()
);

-- 4. Buổi chơi độc lập & Lịch sử điểm
create table if not exists public.game_sessions (
  id text primary key,
  school_id text not null,
  grade_id text not null,
  class_id text not null references public.classes(id) on delete cascade,
  title text not null,
  semester text default 'HK1',
  status text not null default 'active' check (status in ('active','completed')),
  created_at timestamptz not null default now()
);

create table if not exists public.score_history (
  id text primary key,
  session_id text not null references public.game_sessions(id) on delete cascade,
  school_id text not null,
  grade_id text not null,
  class_id text not null references public.classes(id) on delete cascade,
  student_id text not null references public.students(id) on delete cascade,
  question_id text default '',
  action_type text not null check (action_type in ('bonus','penalty','manual','challenge')),
  is_correct boolean,
  delta numeric not null default 0,
  reason text not null default '',
  wheel_label text default '',
  semester text default 'HK1',
  created_at timestamptz not null default now()
);

-- 5. Không gian học tập riêng cho từng lớp (Thông báo, Tài liệu, Liên kết, Bài tập)
create table if not exists public.class_posts (
  id text primary key,
  school_id text not null,
  grade_id text not null,
  class_id text not null references public.classes(id) on delete cascade,
  post_type text not null check (post_type in ('announcement','material','link','assignment')),
  category text default 'Tài liệu ôn tập',
  subject text default 'Chung',
  title text not null,
  content text default '',
  url text default '',
  file_name text default '',
  file_type text default '',
  file_size bigint default 0,
  storage_path text default '',
  file_data_url text default '',
  due_date text default '',
  pinned boolean not null default false,
  hidden boolean not null default false,
  author_name text default 'Giáo viên',
  created_at timestamptz not null default now()
);

-- 6. Cấu hình vòng quay & cài đặt hệ thống (không chứa secret)
create table if not exists public.app_config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- ============================================================================
-- HÀM KIỂM TRA QUYỀN GIÁO VIÊN QUA HEADER x-teacher-token
-- ============================================================================

create or replace function public.is_teacher_request()
returns boolean
language sql
stable
security definer
as $$
  select exists (
    select 1
    from public.teacher_sessions s
    where s.token::text = coalesce(
      (current_setting('request.headers', true)::jsonb ->> 'x-teacher-token'),
      ''
    )
    and s.expires_at > now()
  );
$$;

-- Hàm RPC đăng nhập giáo viên bằng PIN (trả về session token nếu đúng)
create or replace function public.verify_teacher_pin(input_pin text)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_hash text;
  v_token uuid;
begin
  select pin_hash into v_hash from public.teacher_auth where id = 1;
  if v_hash is null or crypt(input_pin, v_hash) <> v_hash then
    return jsonb_build_object('ok', false, 'error', 'Mã PIN không chính xác');
  end if;

  delete from public.teacher_sessions where expires_at < now();
  insert into public.teacher_sessions default values returning token into v_token;
  return jsonb_build_object('ok', true, 'token', v_token::text);
end;
$$;

-- Hàm RPC đổi PIN giáo viên (yêu cầu đúng PIN cũ hoặc token hợp lệ)
create or replace function public.change_teacher_pin(old_pin text, new_pin text)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_hash text;
begin
  if new_pin !~ '^\d{4}$' then
    return jsonb_build_object('ok', false, 'error', 'Mã PIN mới phải gồm đúng 4 chữ số');
  end if;

  select pin_hash into v_hash from public.teacher_auth where id = 1;
  if crypt(old_pin, v_hash) <> v_hash then
    return jsonb_build_object('ok', false, 'error', 'Mã PIN hiện tại không đúng');
  end if;

  update public.teacher_auth
  set pin_hash = crypt(new_pin, gen_salt('bf')), updated_at = now()
  where id = 1;

  return jsonb_build_object('ok', true);
end;
$$;

-- Hàm RPC đăng xuất giáo viên
create or replace function public.logout_teacher_session(p_token text)
returns void
language plpgsql
security definer
as $$
begin
  delete from public.teacher_sessions where token::text = p_token;
end;
$$;

-- ============================================================================
-- BẬT ROW LEVEL SECURITY (RLS) - CHẶN HỌC SINH TỰ Ý GHI/SỬA/XÓA DỮ LIỆU
-- ============================================================================

alter table public.teacher_auth enable row level security;
alter table public.teacher_sessions enable row level security;
alter table public.schools enable row level security;
alter table public.grades enable row level security;
alter table public.classes enable row level security;
alter table public.students enable row level security;
alter table public.questions enable row level security;
alter table public.game_sessions enable row level security;
alter table public.score_history enable row level security;
alter table public.class_posts enable row level security;
alter table public.app_config enable row level security;

-- Không ai được đọc trực tiếp bảng teacher_auth và teacher_sessions từ client
drop policy if exists "deny_all_teacher_auth" on public.teacher_auth;
create policy "deny_all_teacher_auth" on public.teacher_auth for all using (false);

drop policy if exists "deny_all_teacher_sessions" on public.teacher_sessions;
create policy "deny_all_teacher_sessions" on public.teacher_sessions for all using (false);

-- Schools, Grades, Classes: Học sinh được xem để chọn lớp; chỉ giáo viên được sửa
create policy "public_read_schools" on public.schools for select using (true);
create policy "teacher_write_schools" on public.schools for all using (public.is_teacher_request()) with check (public.is_teacher_request());

create policy "public_read_grades" on public.grades for select using (true);
create policy "teacher_write_grades" on public.grades for all using (public.is_teacher_request()) with check (public.is_teacher_request());

create policy "public_read_classes" on public.classes for select using (true);
create policy "teacher_write_classes" on public.classes for all using (public.is_teacher_request()) with check (public.is_teacher_request());

-- Students: Học sinh chỉ tra cứu; chỉ giáo viên được sửa
create policy "public_read_students" on public.students for select using (true);
create policy "teacher_write_students" on public.students for all using (public.is_teacher_request()) with check (public.is_teacher_request());

-- Questions: Chỉ giáo viên mới được xem/sửa ngân hàng câu hỏi & đáp án
create policy "teacher_all_questions" on public.questions for all using (public.is_teacher_request()) with check (public.is_teacher_request());

-- Game Sessions & Score History: Học sinh xem điểm & buổi chơi; chỉ giáo viên được thêm/sửa/xóa
create policy "public_read_sessions" on public.game_sessions for select using (true);
create policy "teacher_write_sessions" on public.game_sessions for all using (public.is_teacher_request()) with check (public.is_teacher_request());

create policy "public_read_scores" on public.score_history for select using (true);
create policy "teacher_write_scores" on public.score_history for all using (public.is_teacher_request()) with check (public.is_teacher_request());

-- Class Posts (Không gian học tập): Học sinh chỉ xem bài không bị ẩn; chỉ giáo viên đăng/sửa/xóa
create policy "public_read_posts" on public.class_posts for select using (hidden = false or public.is_teacher_request());
create policy "teacher_write_posts" on public.class_posts for all using (public.is_teacher_request()) with check (public.is_teacher_request());

-- App Config
create policy "public_read_config" on public.app_config for select using (true);
create policy "teacher_write_config" on public.app_config for all using (public.is_teacher_request()) with check (public.is_teacher_request());

-- ============================================================================
-- STORAGE BUCKET CHO TÀI LIỆU LỚP HỌC (Tùy chọn khi đính kèm file lớn)
-- ============================================================================
insert into storage.buckets (id, name, public)
values ('lucky-class-materials', 'lucky-class-materials', true)
on conflict (id) do nothing;

create policy "public_read_materials_bucket"
on storage.objects for select
using (bucket_id = 'lucky-class-materials');

create policy "teacher_upload_materials_bucket"
on storage.objects for insert
with check (bucket_id = 'lucky-class-materials' and public.is_teacher_request());

create policy "teacher_delete_materials_bucket"
on storage.objects for delete
using (bucket_id = 'lucky-class-materials' and public.is_teacher_request());
