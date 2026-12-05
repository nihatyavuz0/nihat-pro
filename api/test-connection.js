const sec = require('./_security');

const GOOGLE_ADS_API_VERSIONS = ['v26', 'v25', 'v24', 'v23'];

async function apiCall(method, url, headers = {}, bodyStr = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14000);
  try {
    const resp = await fetch(url, {
      method,
      headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, headers),
      body: bodyStr && ['POST', 'PUT', 'PATCH'].includes(method) ? bodyStr : undefined,
      signal: controller.signal
    });
    const text = await resp.text();
    clearTimeout(timer);
    return { ok: resp.ok, status: resp.status, text };
  } catch {
    clearTimeout(timer);
    return { ok: false, status: 0, text: '' };
  }
}

async function refreshGoogleOAuthToken(clientId, clientSecret, refreshToken) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    });
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: controller.signal
    });
    const data = await resp.json().catch(() => null);
    clearTimeout(timer);
    if (resp.ok && data && data.access_token) {
      return { ok: true, accessToken: String(data.access_token).trim() };
    }
    return { ok: false, error: (data && data.error) || `HTTP ${resp.status}` };
  } catch {
    clearTimeout(timer);
    return { ok: false, error: 'Ağ hatası' };
  }
}

function parseGoogleAdsError(status, rawText) {
  let reasonCodes = [];
  let apiMessage = '';
  try {
    const parsed = JSON.parse(rawText || '{}');
    const errObj = Array.isArray(parsed) ? (parsed[0] && parsed[0].error) : parsed.error;
    if (errObj) {
      if (errObj.status) reasonCodes.push(String(errObj.status));
      if (errObj.message) apiMessage = String(errObj.message);
      if (Array.isArray(errObj.details)) {
        for (const d of errObj.details) {
          if (Array.isArray(d.errors)) {
            for (const item of d.errors) {
              if (item && item.errorCode && typeof item.errorCode === 'object') {
                for (const val of Object.values(item.errorCode)) {
                  if (val) reasonCodes.push(String(val));
                }
              }
              if (item && item.message && !apiMessage) apiMessage = String(item.message);
            }
          }
        }
      }
    }
  } catch {}

  const joined = reasonCodes.join(' ').toUpperCase();
  if (joined.includes('DEVELOPER_TOKEN_NOT_APPROVED')) {
    return 'Developer Token şu an Test Hesabı (Test Access) modunda. Canlı müşteri hesabına bağlanmak için MCC → API Merkezi üzerinden Temel Erişim (Basic Access) onayı almanız veya Test Hesabı ID kullanmanız gerekir.';
  }
  if (joined.includes('DEVELOPER_TOKEN_INVALID') || joined.includes('DEVELOPER_TOKEN_PROHIBITED')) {
    return 'Developer Token geçersiz veya askıda. MCC → API Merkezi ekranındaki Developer Token değerini boşluk olmadan kontrol edin.';
  }
  if (status === 401 || joined.includes('UNAUTHENTICATED') || joined.includes('OAUTH_TOKEN_INVALID') || joined.includes('OAUTH_TOKEN_EXPIRED')) {
    return 'OAuth 2.0 Access Token süresi dolmuş (1 saat) veya geçersiz. OAuth Playground’dan yeni token üretin veya kalıcı otomatik yenileme için Refresh Token + Client ID/Secret alanlarını doldurun.';
  }
  if (joined.includes('USER_PERMISSION_DENIED') || joined.includes('PERMISSION_DENIED') || status === 403) {
    return 'Bu Google hesabının girdiğiniz Müşteri ID veya MCC Yönetici ID üzerinde erişim yetkisi yok. OAuth yetkisini MCC’de yetkili Google hesabıyla verdiğinizden ve MCC Yönetici ID’nin doğru olduğundan emin olun.';
  }
  if (joined.includes('CUSTOMER_NOT_ENABLED')) {
    return 'Girilen Google Ads Müşteri ID etkin değil veya durdurulmuş.';
  }
  if (joined.includes('NOT_ADS_USER')) {
    return 'OAuth yetkisi verilen Google hesabı herhangi bir Google Ads hesabına bağlı değil.';
  }
  const cleanDetail = sec.redactSensitiveText(apiMessage || reasonCodes[0] || '');
  return `Google Ads API hatası (HTTP ${status || 'Ağ'})${cleanDetail ? `: ${cleanDetail}` : ': OAuth Token veya Developer Token yetkilerini kontrol edin.'}`;
}

async function probeGoogleAdsList(accessToken, devToken, mgr) {
  const hdrs = { Authorization: `Bearer ${accessToken}`, 'developer-token': devToken };
  if (mgr) hdrs['login-customer-id'] = mgr;

  let lastResult = { ok: false, status: 0, text: '', version: GOOGLE_ADS_API_VERSIONS[0] };
  for (const ver of GOOGLE_ADS_API_VERSIONS) {
    const r = await apiCall('GET', `https://googleads.googleapis.com/${ver}/customers:listAccessibleCustomers`, hdrs);
    lastResult = Object.assign({}, r, { version: ver });
    if (r.status !== 404) {
      return lastResult;
    }
  }
  return lastResult;
}

module.exports = async (req, res) => {
  if (sec.handlePreflight(req, res)) return;
  if (req.method !== 'POST') {
    sec.setSecurityHeaders(req, res);
    return res.status(405).json({ ok: false, message: 'Method not allowed' });
  }

  // Admin-only action: testing & storing platform credentials
  const session = sec.requireAuth(req, res, {
    role: 'admin',
    bucket: 'test-conn',
    rateLimit: { max: 20, windowMs: 60000 }
  });
  if (!session) return;

  try {
    const payload = sec.parseSafeBody(req, 16384);
    const platform = String(payload.platform || '').trim();
    const incomingCfg = payload.config && typeof payload.config === 'object' ? payload.config : {};

    if (!sec.VAULT_PLATFORMS[platform]) {
      return res.status(400).json({ ok: false, message: 'Bilinmeyen platform.' });
    }

    // Persist non-empty secret updates into encrypted cloud/server vault first, then read authoritative credentials
    await sec.saveServerPlatformCredentials(platform, incomingCfg);
    const serverCfg = await sec.getServerPlatformCredentials(platform);
    const cfg = Object.assign({}, serverCfg);
    for (const k of Object.keys(incomingCfg)) {
      const v = String(incomingCfg[k] || '').trim();
      if (v && !v.startsWith('••••') && v !== '__CLEAR__') cfg[k] = v;
    }

    if (platform === 'gemini') {
      const key = String(cfg.apiKey || '').trim();
      if (!key) return res.status(400).json({ ok: false, message: 'Gemini API Anahtarı sunucuda tanımlı değil.' });
      // Send API key in header (x-goog-api-key) rather than URL query parameter
      const r = await apiCall('GET', 'https://generativelanguage.googleapis.com/v1beta/models', {
        'x-goog-api-key': key
      });
      return res.status(200).json(
        r.ok
          ? { ok: true, message: `Google Gemini API bağlantısı başarıyla doğrulandı (HTTP ${r.status}).` }
          : { ok: false, message: `Gemini API doğrulama hatası (HTTP ${r.status || 'Ağ'}): API anahtarını kontrol edin.` }
      );
    }

    if (platform === 'openai') {
      const key = String(cfg.apiKey || '').trim();
      if (!key) return res.status(400).json({ ok: false, message: 'OpenAI API Anahtarı sunucuda tanımlı değil.' });
      const r = await apiCall('GET', 'https://api.openai.com/v1/models', { Authorization: `Bearer ${key}` });
      return res.status(200).json(
        r.ok
          ? { ok: true, message: 'OpenAI API bağlantısı başarıyla doğrulandı.' }
          : { ok: false, message: `OpenAI API doğrulama hatası (HTTP ${r.status || 'Ağ'}).` }
      );
    }

    if (platform === 'meta_ads') {
      const token = String(cfg.accessToken || '').trim();
      let accId = String(cfg.adAccountId || '').trim().replace(/[^a-zA-Z0-9_]/g, '');
      if (!token || !accId) {
        return res.status(400).json({ ok: false, message: 'Meta Ads için Access Token ve Reklam Hesabı ID gereklidir.' });
      }
      if (!accId.startsWith('act_')) accId = 'act_' + accId;
      // Send Meta token in Authorization header instead of URL query string
      const r = await apiCall(
        'GET',
        `https://graph.facebook.com/v21.0/${encodeURIComponent(accId)}?fields=name,account_status,currency`,
        { Authorization: `Bearer ${token}` }
      );
      return res.status(200).json(
        r.ok
          ? { ok: true, message: `Meta Marketing API bağlantısı doğrulandı (${accId}).` }
          : { ok: false, message: `Meta Graph API hatası (HTTP ${r.status || 'Ağ'}): Token veya ads_management iznini kontrol edin.` }
      );
    }

    if (platform === 'google_ads') {
      const devToken = String(cfg.developerToken || '').trim();
      let accessToken = String(cfg.accessToken || '').trim();
      const clientId = String(cfg.clientId || '').trim();
      const clientSecret = String(cfg.clientSecret || '').trim();
      const refreshToken = String(cfg.refreshToken || '').trim();
      const custId = String(cfg.customerId || '').replace(/[^0-9]/g, '');
      const mgr = String(cfg.managerId || '').replace(/[^0-9]/g, '');

      const canAutoRefresh = Boolean(clientId && clientSecret && refreshToken);
      if (!devToken || (!accessToken && !canAutoRefresh) || custId.length !== 10) {
        return res.status(400).json({
          ok: false,
          message: 'Google Ads için 10 haneli Müşteri ID, Developer Token ve OAuth Access Token (veya Refresh Token + Client ID/Secret) gereklidir.'
        });
      }

      let refreshedNow = false;
      if (!accessToken && canAutoRefresh) {
        const ref = await refreshGoogleOAuthToken(clientId, clientSecret, refreshToken);
        if (!ref.ok) {
          return res.status(200).json({
            ok: false,
            message: `OAuth Refresh Token yenileme hatası (${ref.error}): Client ID, Client Secret ve Refresh Token bilgilerini kontrol edin.`
          });
        }
        accessToken = ref.accessToken;
        refreshedNow = true;
        await sec.saveServerPlatformCredentials('google_ads', { accessToken });
      }

      let r = await probeGoogleAdsList(accessToken, devToken, mgr);
      if (r.status === 401 && canAutoRefresh && !refreshedNow) {
        const ref = await refreshGoogleOAuthToken(clientId, clientSecret, refreshToken);
        if (ref.ok) {
          accessToken = ref.accessToken;
          refreshedNow = true;
          await sec.saveServerPlatformCredentials('google_ads', { accessToken });
          r = await probeGoogleAdsList(accessToken, devToken, mgr);
        }
      }

      if (!r.ok) {
        return res.status(200).json({ ok: false, message: parseGoogleAdsError(r.status, r.text) });
      }

      // Also verify access to the specific Customer ID (and MCC login-customer-id if provided)
      const hdrs = { Authorization: `Bearer ${accessToken}`, 'developer-token': devToken };
      if (mgr) hdrs['login-customer-id'] = mgr;
      const custCheck = await apiCall(
        'POST',
        `https://googleads.googleapis.com/${r.version}/customers/${custId}/googleAds:search`,
        hdrs,
        JSON.stringify({ query: 'SELECT customer.id, customer.descriptive_name FROM customer LIMIT 1' })
      );

      if (custCheck.ok) {
        let acctName = '';
        try {
          const parsed = JSON.parse(custCheck.text || '{}');
          acctName = (parsed.results && parsed.results[0] && parsed.results[0].customer && parsed.results[0].customer.descriptiveName) || '';
        } catch {}
        const label = acctName ? `${sec.redactSensitiveText(acctName)} (${custId})` : custId;
        const autoNote = canAutoRefresh ? ' · Otomatik token yenileme aktif' : '';
        return res.status(200).json({
          ok: true,
          message: `Google Ads API (${r.version}) başarıyla doğrulandı — Hesap: ${label}${autoNote}.`
        });
      }

      return res.status(200).json({
        ok: false,
        message: parseGoogleAdsError(custCheck.status, custCheck.text)
      });
    }

    if (platform === 'google_merchant') {
      const mId = String(cfg.merchantId || '').replace(/[^0-9]/g, '');
      const accessToken = String(cfg.accessToken || '').trim();
      if (!mId || !accessToken) {
        return res.status(400).json({ ok: false, message: 'Google Merchant Center için Merchant ID ve OAuth Access Token gereklidir.' });
      }
      const r = await apiCall('GET', `https://shoppingcontent.googleapis.com/content/v2.1/${mId}/accounts/${mId}`, {
        Authorization: `Bearer ${accessToken}`
      });
      return res.status(200).json(
        r.ok
          ? { ok: true, message: `Google Merchant Center API bağlantısı doğrulandı (Merchant #${mId}).` }
          : { ok: false, message: `Merchant Center API hatası (HTTP ${r.status || 'Ağ'}): Content API iznini kontrol edin.` }
      );
    }

    if (platform === 'pagespeed') {
      const key = String(cfg.apiKey || '').trim();
      if (!key) return res.status(400).json({ ok: false, message: 'PageSpeed Insights API Anahtarı sunucuda tanımlı değil.' });
      const r = await apiCall('GET', `https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=https://example.com&category=SEO&key=${encodeURIComponent(key)}`);
      return res.status(200).json(
        r.ok
          ? { ok: true, message: 'Google PageSpeed Insights API başarıyla doğrulandı.' }
          : { ok: false, message: `PageSpeed API hatası (HTTP ${r.status || 'Ağ'}).` }
      );
    }

    return res.status(400).json({ ok: false, message: 'Bilinmeyen platform.' });
  } catch (err) {
    const code = (err && err.statusCode) || 400;
    return res.status(code).json({ ok: false, message: 'Bağlantı testi sırasında geçersiz istek algılandı.' });
  }
};
