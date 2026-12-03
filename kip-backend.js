/*
 * kip-backend.js — penghubung halaman KIP TOEFL ke backend VPS.
 * Menggantikan supabase-js: bentuk pemanggilannya sama (createClient, functions.invoke,
 * rpc, from().insert, storage.createSignedUrl) supaya halaman tes tidak perlu dirombak.
 */
(function () {
  "use strict";

  // Pesan ramah untuk alasan penolakan dari server.
  var REASONS = {
    no_active_access:
      "Pembayaran aktif belum ditemukan untuk email ini. Pastikan email sama dengan saat membayar, atau selesaikan pembayaran dulu.",
    payment_pending: "Pembayaran untuk email ini masih menunggu. Selesaikan pembayaran di Midtrans, lalu coba lagi.",
    email_not_verified: "Email belum terverifikasi. Kirim kode OTP lalu masukkan kodenya dulu.",
    verification_expired: "Kode verifikasi sudah kedaluwarsa. Kirim kode baru.",
    verification_already_used: "Kode verifikasi ini sudah dipakai. Kirim kode baru.",
    access_already_started: "Tes untuk pembelian ini sudah dimulai. Muat ulang halaman lalu pilih Lanjutkan.",
    mail_not_configured: "Pengiriman kode lewat email belum aktif. Silakan hubungi admin KIP.",
  };
  var NETWORK_MESSAGE = "Tidak bisa terhubung ke server KIP TOEFL. Periksa koneksi internet lalu coba lagi.";

  function makeError(body, status) {
    body = body || {};
    var msg = (body.code && REASONS[body.code]) || (body.reason && REASONS[body.reason]) || body.error || body.message || body.reason;
    if (!msg) msg = status === 429 ? "Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi." : "Server mengalami kendala (kode " + status + ").";
    var err = new Error(msg);
    err.name = "KipBackendError";
    err.status = status;
    err.code = body.code || null;
    err.reason = body.reason || null;
    err.details = body.details || null;
    err.body = body;
    return err;
  }

  function networkError(e) {
    var err = new Error(NETWORK_MESSAGE);
    err.name = "KipNetworkError";
    err.cause = e;
    return err;
  }

  function encodePath(p) {
    return String(p || "")
      .split("/")
      .map(encodeURIComponent)
      .join("/");
  }

  function KipClient(baseUrl) {
    var self = this;
    this.base = String(baseUrl || "").replace(/\/+$/, "");
    this.functions = {
      invoke: function (name, options) {
        return self._call("/functions/v1/" + encodeURIComponent(name), (options && options.body) || {});
      },
    };
    this.storage = {
      from: function (bucket) {
        return {
          createSignedUrl: function (path, expiresIn) {
            return self
              ._call("/storage/v1/object/sign/" + encodeURIComponent(bucket) + "/" + encodePath(path), { expiresIn: expiresIn })
              .then(function (res) {
                if (res.error) return res;
                return { data: { signedUrl: self.base + "/storage/v1" + res.data.signedURL }, error: null };
              });
          },
        };
      },
    };
    // Login admin lama (Supabase Auth) belum dipindahkan ke VPS.
    this.auth = {
      getSession: function () {
        return Promise.resolve({ data: { session: null }, error: null });
      },
      getUser: function () {
        return Promise.resolve({ data: { user: null }, error: null });
      },
      signInWithPassword: function () {
        return Promise.resolve({ data: null, error: new Error("Login admin belum tersedia di server VPS.") });
      },
      signOut: function () {
        return Promise.resolve({ error: null });
      },
      onAuthStateChange: function () {
        return { data: { subscription: { unsubscribe: function () {} } } };
      },
    };
  }

  KipClient.prototype._call = function (path, body) {
    return fetch(this.base + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body == null ? {} : body),
      cache: "no-store",
    }).then(
      function (res) {
        return res.text().then(function (text) {
          var data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (e) {
              data = { message: text.slice(0, 200) };
            }
          }
          if (!res.ok) return { data: null, error: makeError(data, res.status), status: res.status };
          return { data: data, error: null, status: res.status };
        });
      },
      function (e) {
        return { data: null, error: networkError(e), status: 0 };
      }
    );
  };

  KipClient.prototype.rpc = function (fn, args) {
    return this._call("/rest/v1/rpc/" + encodeURIComponent(fn), args || {});
  };

  KipClient.prototype.from = function (table) {
    var self = this;
    return {
      insert: function (rows) {
        return self._call("/rest/v1/" + encodeURIComponent(table), rows).then(function (res) {
          return { data: null, error: res.error, status: res.status };
        });
      },
    };
  };

  window.supabase = {
    createClient: function (url) {
      return new KipClient(url);
    },
  };
  window.KipBackend = { createClient: window.supabase.createClient, reasons: REASONS };
})();
