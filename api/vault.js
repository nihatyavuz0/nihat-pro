const sec = require('./_security');
const googleAdsBridge = require('./_google-ads-bridge');

module.exports = async (req, res) => {
  if (sec.handlePreflight(req, res)) return;

  // Delegate Google Ads Scripts Bridge requests cleanly without exceeding Vercel Hobby's 12-function limit
  const hasBridgeHeader = Boolean(req.headers && req.headers['x-bridge-token']);
  const reqUrl = String(req.url || '');
  if (hasBridgeHeader || reqUrl.includes('bridge=google_ads')) {
    return googleAdsBridge(req, res);
  }

  // Admin-only endpoint: role checked on server on every request!
  const session = sec.requireAuth(req, res, {
    role: 'admin',
    bucket: 'vault',
    rateLimit: { max: 30, windowMs: 60000 }
  });
  if (!session) return;

  if (req.method === 'GET') {
    const providers = await sec.getVaultPublicSummary();
    return res.status(200).json({
      ok: true,
      cloudMode: sec.IS_PRODUCTION_CLOUD,
      cloudSync: sec.isCloudKvConfigured(),
      providers
    });
  }

  if (req.method === 'POST') {
    try {
      const body = sec.parseSafeBody(req, 16384);
      const platform = String(body.platform || '').trim();
      const config = body.config && typeof body.config === 'object' ? body.config : {};
      if (!sec.VAULT_PLATFORMS[platform]) {
        return res.status(400).json({ ok: false, error: 'Geçersiz API platformu.' });
      }

      const result = await sec.saveServerPlatformCredentials(platform, config);
      sec.logSecurityEvent('INFO', 'VAULT_CREDENTIALS_UPDATED', req, {
        user: session.user,
        detail: `Platform güncellendi: ${platform}`
      });

      const providers = await sec.getVaultPublicSummary();
      return res.status(200).json({
        ok: true,
        persistedOnDisk: result.persistedOnDisk,
        persistedInCloud: Boolean(result.persistedInCloud),
        cloudSync: sec.isCloudKvConfigured(),
        cloudEnvRequired: result.cloudEnvRequired,
        providers,
        message: result.persistedInCloud
          ? 'API bilgileri AES-256-GCM ile şifrelenerek kalıcı bulut kasasına kaydedildi (tüm cihazlarınızla senkron).'
          : result.cloudEnvRequired
            ? 'Bulut ortamında kalıcı API anahtarları için bulut depolama bağlantısı gereklidir.'
            : 'API bilgileri AES-256-GCM ile şifrelenerek yalnızca sunucu kasasına kaydedildi.'
      });
    } catch (err) {
      const code = (err && err.statusCode) || 400;
      return res.status(code).json({ ok: false, error: 'API kasası güncellenemedi.' });
    }
  }

  return res.status(405).json({ ok: false, error: 'Method not allowed' });
};
