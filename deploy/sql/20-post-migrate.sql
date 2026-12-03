-- Tambahan untuk alur pembayaran yang lebih rapi (nama pembeli, pakai ulang transaksi pending,
-- batas waktu bayar, status mentah Midtrans) + indeks.
ALTER TABLE public.payment_transactions
  ADD COLUMN IF NOT EXISTS customer_name text,
  ADD COLUMN IF NOT EXISTS snap_token text,
  ADD COLUMN IF NOT EXISTS snap_redirect_url text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS midtrans_status text;

CREATE UNIQUE INDEX IF NOT EXISTS payment_transactions_order_id_key
  ON public.payment_transactions (order_id);
CREATE INDEX IF NOT EXISTS payment_transactions_email_lookup_idx
  ON public.payment_transactions (customer_email, product_code, status, access_status);
CREATE INDEX IF NOT EXISTS full_test_email_verifications_email_created_idx
  ON public.full_test_email_verifications (email, created_at DESC);

-- Role aplikasi (bukan superuser). BYPASSRLS karena tabel lama memakai RLS untuk role anon Supabase,
-- sedangkan akses dari halaman sekarang selalu lewat API yang memeriksa token sendiri.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'toefl_app') THEN
    CREATE ROLE toefl_app LOGIN BYPASSRLS;
  END IF;
END $$;
ALTER ROLE toefl_app BYPASSRLS;
GRANT USAGE ON SCHEMA public, auth TO toefl_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO toefl_app;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO toefl_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, auth TO toefl_app;
