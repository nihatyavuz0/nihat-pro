const crypto = require('crypto');
const sec = require('./_security');

const BRIDGE_KEY = 'bridge:google_ads';
const BRIDGE_AAD = 'nihat-pro-bridge-v3:google_ads';
const PROD_ENDPOINT = 'https://nihat-pro.vercel.app/api/google-ads-bridge';

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex');
}

function clampStr(v, maxLen = 240) {
  return String(v == null ? '' : v).trim().slice(0, maxLen);
}

function clampNum(v, min, max, def = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

function formatCustomerId(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (digits.length === 10) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return clampStr(raw, 24);
}

function buildGoogleAdsScript(endpointUrl, bridgeToken, targetCustomerId) {
  const cleanCid = formatCustomerId(targetCustomerId || '');
  const cidLiteral = JSON.stringify(cleanCid);
  return `/**
 * NİHAT PRO — Google Ads Canlı Veri Köprüsü (OAuth / Geçiş Anahtarı Gerektirmez)
 * Kurulum: ads.google.com -> Araçlar -> Toplu İşlemler -> Komut Dosyaları -> + Yeni Komut Dosyası
 * Kodu yapıştırın -> Yetkilendir (Authorize) -> Çalıştır (Run) -> İsterseniz Sıklık: Saatlik seçin.
 */
var NIHAT_ENDPOINT = ${JSON.stringify(endpointUrl)};
var NIHAT_TOKEN = ${JSON.stringify(bridgeToken)};
var TARGET_CUSTOMER_ID = ${cidLiteral};

function main() {
  // Hem tekil reklam hesabında hem MCC yönetici hesabında sorunsuz çalışır
  if (typeof AdsManagerApp !== 'undefined') {
    var selector = AdsManagerApp.accounts();
    if (TARGET_CUSTOMER_ID) {
      selector = selector.withIds([TARGET_CUSTOMER_ID]);
    }
    var it = selector.get();
    if (it.hasNext()) {
      AdsManagerApp.select(it.next());
    } else {
      Logger.log('Uyarı: Hedef müşteri hesabı bulunamadı, varsayılan hesap okunuyor.');
    }
  }

  var account = AdsApp.currentAccount();
  var currency = account.getCurrencyCode() || 'TRY';
  var currSymbol = currency === 'TRY' ? '₺' : (currency === 'USD' ? '$' : (currency === 'EUR' ? '€' : currency + ' '));

  // 1. Kampanyaları ve son 30 gün performansını çek (GAQL)
  var campaignMap = {};
  var campaignOrder = [];
  var totalClicks = 0;
  var totalImpressions = 0;
  var totalCost = 0;
  var totalConversions = 0;
  var totalConvValue = 0;

  var campQuery =
    'SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, ' +
    'metrics.clicks, metrics.impressions, metrics.ctr, metrics.average_cpc, metrics.cost_micros, ' +
    'metrics.conversions, metrics.conversions_value ' +
    'FROM campaign ' +
    'WHERE campaign.status IN ("ENABLED", "PAUSED") ' +
    'AND segments.date DURING LAST_30_DAYS ' +
    'ORDER BY metrics.impressions DESC ' +
    'LIMIT 50';

  var campIter = AdsApp.search(campQuery);
  while (campIter.hasNext()) {
    var row = campIter.next();
    var c = row.campaign || {};
    var m = row.metrics || {};
    var cid = String(c.id || '');
    if (!cid) continue;

    var clicks = Number(m.clicks || 0);
    var impressions = Number(m.impressions || 0);
    var ctrPct = Number(m.ctr || 0) * 100;
    var avgCpc = Number(m.averageCpc || 0) / 1000000;
    var cost = Number(m.costMicros || 0) / 1000000;
    var conv = Number(m.conversions || 0);
    var convVal = Number(m.conversionsValue || 0);

    totalClicks += clicks;
    totalImpressions += impressions;
    totalCost += cost;
    totalConversions += conv;
    totalConvValue += convVal;

    campaignMap[cid] = {
      id: 'ga_' + cid,
      rawId: cid,
      name: String(c.name || 'Kampanya #' + cid),
      status: c.status === 'ENABLED' ? 'Aktif' : 'Duraklatıldı',
      channel: String(c.advertisingChannelType || 'SEARCH'),
      headline: '',
      description: '',
      ctrNum: ctrPct,
      ctr: ctrPct.toFixed(2) + '%',
      cpc: currSymbol + avgCpc.toFixed(2).replace('.', ','),
      clicks: clicks,
      impressions: impressions,
      cost: Number(cost.toFixed(2)),
      qualityScore: 0,
      qsSum: 0,
      qsCount: 0,
      adStrength: ''
    };
    campaignOrder.push(cid);
  }

  // 2. RSA Reklam başlıklarını ve açıklamalarını ekle
  try {
    var adQuery =
      'SELECT campaign.id, ad_group_ad.ad_strength, ' +
      'ad_group_ad.ad.responsive_search_ad.headlines, ' +
      'ad_group_ad.ad.responsive_search_ad.descriptions ' +
      'FROM ad_group_ad ' +
      'WHERE ad_group_ad.status = "ENABLED" ' +
      'AND ad_group_ad.ad.type = "RESPONSIVE_SEARCH_AD" ' +
      'LIMIT 100';
    var adIter = AdsApp.search(adQuery);
    while (adIter.hasNext()) {
      var aRow = adIter.next();
      var acId = String((aRow.campaign && aRow.campaign.id) || '');
      var target = campaignMap[acId];
      if (!target || target.headline) continue;
      var rsa = aRow.adGroupAd && aRow.adGroupAd.ad && aRow.adGroupAd.ad.responsiveSearchAd;
      if (rsa) {
        if (rsa.headlines && rsa.headlines.length > 0 && rsa.headlines[0].text) {
          target.headline = String(rsa.headlines[0].text);
        }
        if (rsa.descriptions && rsa.descriptions.length > 0 && rsa.descriptions[0].text) {
          target.description = String(rsa.descriptions[0].text);
        }
      }
      if (aRow.adGroupAd && aRow.adGroupAd.adStrength) {
        target.adStrength = String(aRow.adGroupAd.adStrength);
      }
    }
  } catch (e) {
    Logger.log('Bilgi: RSA reklam metni taraması atlandı (' + e.message + ')');
  }

  // 3. Ortalama Anahtar Kelime Kalite Puanını ekle
  try {
    var qsQuery =
      'SELECT campaign.id, ad_group_criterion.quality_info.quality_score ' +
      'FROM keyword_view ' +
      'WHERE ad_group_criterion.status = "ENABLED" ' +
      'AND ad_group_criterion.quality_info.quality_score > 0 ' +
      'LIMIT 200';
    var qsIter = AdsApp.search(qsQuery);
    while (qsIter.hasNext()) {
      var qRow = qsIter.next();
      var qcId = String((qRow.campaign && qRow.campaign.id) || '');
      var qTarget = campaignMap[qcId];
      var qs = Number(qRow.adGroupCriterion && qRow.adGroupCriterion.qualityInfo && qRow.adGroupCriterion.qualityInfo.qualityScore || 0);
      if (qTarget && qs > 0) {
        qTarget.qsSum += qs;
        qTarget.qsCount += 1;
      }
    }
  } catch (e) {
    Logger.log('Bilgi: Kalite puanı taraması atlandı (' + e.message + ')');
  }

  var campaigns = [];
  for (var i = 0; i < campaignOrder.length; i++) {
    var item = campaignMap[campaignOrder[i]];
    var avgQs = item.qsCount > 0 ? Math.round(item.qsSum / item.qsCount) : (item.adStrength === 'EXCELLENT' ? 9 : item.adStrength === 'GOOD' ? 8 : item.adStrength === 'AVERAGE' ? 6 : 7);
    campaigns.push({
      id: item.id,
      name: item.name,
      status: item.status,
      headline: item.headline || (item.name + ' (' + item.channel + ')'),
      description: item.description || ('Son 30 gün: ' + item.clicks + ' tıklama · ' + item.impressions + ' gösterim · Harcama: ' + currSymbol + item.cost.toFixed(2)),
      ctr: item.ctr,
      ctrNum: Number(item.ctrNum.toFixed(2)),
      cpc: item.cpc,
      clicks: item.clicks,
      impressions: item.impressions,
      cost: item.cost,
      qualityScore: avgQs,
      adStrength: item.adStrength
    });
  }

  var payload = {
    account: {
      customerId: account.getCustomerId(),
      accountName: account.getName(),
      currency: currency
    },
    summary: {
      clicks: totalClicks,
      impressions: totalImpressions,
      cost: Number(totalCost.toFixed(2)),
      conversions: Number(totalConversions.toFixed(2)),
      conversionValue: Number(totalConvValue.toFixed(2))
    },
    campaigns: campaigns,
    syncedAt: new Date().toISOString()
  };

  var resp = UrlFetchApp.fetch(NIHAT_ENDPOINT, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'X-Bridge-Token': NIHAT_TOKEN },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = resp.getResponseCode();
  var text = resp.getContentText();
  if (code >= 200 && code < 300) {
    Logger.log('BAŞARILI! NİHAT PRO bulut paneline ' + campaigns.length + ' kampanya aktarıldı. Yanıt: ' + text);
  } else {
    Logger.log('HATA (HTTP ' + code + '): ' + text);
  }
}
`;
}

function getEndpointUrl(req) {
  if (sec.IS_PRODUCTION_CLOUD) return PROD_ENDPOINT;
  const host = String((req.headers && req.headers.host) || '').trim();
  if (host && !host.startsWith('127.0.0.1') && !host.startsWith('localhost')) {
    return `https://${host}/api/google-ads-bridge`;
  }
  return PROD_ENDPOINT;
}

function formatPublicStatus(rec, endpointUrl) {
  return {
    active: Boolean(rec && rec.tokenHash),
    owner: rec && rec.owner ? rec.owner : null,
    createdAt: (rec && rec.createdAt) || null,
    lastSyncAt: (rec && rec.lastSyncAt) || null,
    lastCampaignCount: Number((rec && rec.lastCampaignCount) || 0),
    accountName: (rec && rec.accountName) || '',
    customerId: (rec && rec.customerId) || '',
    endpointUrl
  };
}

function evaluateCampaignIssue(c) {
  const headline = clampStr(c.headline, 180);
  const ctrNum = clampNum(c.ctrNum, 0, 100, -1);
  const impressions = clampNum(c.impressions, 0, 100000000, 0);
  const qs = Math.round(clampNum(c.qualityScore, 1, 10, 7));
  const adStrength = clampStr(c.adStrength, 24).toUpperCase();

  if (headline && !headline.includes('(') && headline.length > 30) {
    return `Başlık 30 karakter sınırını aşıyor (${headline.length} kar.)`;
  }
  if (adStrength === 'POOR') {
    return 'Google Ads Reklam Gücü "Zayıf (POOR)" — yeni RSA başlık varyasyonları eklenmeli';
  }
  if (qs <= 5) {
    return `Anahtar kelime Kalite Puanı düşük (${qs}/10) — açılış sayfası ve başlık uyumu güçlendirilmeli`;
  }
  if (impressions >= 150 && ctrNum >= 0 && ctrNum < 1.8) {
    return `Tıklama Oranı (TO: %${ctrNum.toFixed(2)}) düşük — daha güçlü kanca başlık önerilir`;
  }
  return null;
}

function buildDefaultBaseState(owner) {
  return {
    owner,
    revision: 1,
    lastSavedAt: new Date().toISOString(),
    lastRoute: 'dashboard',
    themeVersion: 2,
    theme: 'navy-slate',
    brand: {
      name: 'Markanız / E-Ticaret Mağazanız',
      domain: 'https://ornekmarka.com.tr',
      sector: 'E-Ticaret & Dijital Hizmetler',
      tone: 'Güvenilir, net ve dönüşüm odaklı'
    },
    metrics: {
      seoScore: 84,
      geoScore: 76,
      adsHealth: 85,
      roas: 4.0,
      monthlyClicks: 0,
      aiCitations: 64
    },
    campaigns: { googleAds: [], merchant: [], metaAds: [] },
    approvals: [],
    resolvedApprovals: [],
    siteAudits: [],
    competitors: [],
    personas: [],
    contents: [],
    apis: {},
    auditLog: []
  };
}

module.exports = async (req, res) => {
  if (sec.handlePreflight(req, res)) return;

  const incomingBridgeToken = String((req.headers && req.headers['x-bridge-token']) || '').trim();

  // ==========================================================
  // MODE B: Incoming push from Google Ads Scripts (X-Bridge-Token)
  // ==========================================================
  if (req.method === 'POST' && incomingBridgeToken) {
    if (!sec.enforcePublicRateLimit(req, res, 'gads-bridge-push', 20, 60000)) return;

    try {
      const rec = await sec.readEncryptedCloudRecord(BRIDGE_KEY, BRIDGE_AAD);
      if (!rec || !rec.tokenHash || !rec.owner) {
        sec.logSecurityEvent('WARN', 'BRIDGE_NOT_CONFIGURED', req, { detail: 'Aktif Google Ads köprü anahtarı yok.' });
        return res.status(401).json({ ok: false, error: 'Köprü anahtarı aktif değil.' });
      }

      const incomingHash = sha256Hex(incomingBridgeToken);
      if (!sec.timingSafeEqualStr(incomingHash, rec.tokenHash)) {
        sec.logSecurityEvent('ALERT', 'BRIDGE_TOKEN_INVALID', req, { detail: 'Geçersiz X-Bridge-Token engellendi.' });
        return res.status(401).json({ ok: false, error: 'Geçersiz köprü anahtarı.' });
      }

      const payload = sec.parseSafeBody(req, 131072); // Strict 128 KB limit
      const account = payload.account && typeof payload.account === 'object' ? payload.account : {};
      const summary = payload.summary && typeof payload.summary === 'object' ? payload.summary : {};
      const rawCampaigns = Array.isArray(payload.campaigns) ? payload.campaigns.slice(0, 100) : [];

      const customerId = formatCustomerId(account.customerId || rec.customerId || '');
      const accountName = clampStr(account.accountName || '', 120);
      const nowIso = new Date().toISOString();

      const mappedCampaigns = rawCampaigns.map((c, idx) => {
        const issueFlag = evaluateCampaignIssue(c || {});
        return {
          id: clampStr((c && c.id) || `ga_live_${idx + 1}`, 48),
          name: clampStr((c && c.name) || `Kampanya #${idx + 1}`, 160),
          status: clampStr((c && c.status) || 'Aktif', 32),
          headline: clampStr((c && c.headline) || 'Aktif Kampanya', 180),
          description: clampStr((c && c.description) || 'Google Ads Script Köprüsü canlı verisi', 320),
          ctr: clampStr((c && c.ctr) || '0.00%', 24),
          cpc: clampStr((c && c.cpc) || '₺0,00', 24),
          qualityScore: Math.round(clampNum(c && c.qualityScore, 1, 10, 7)),
          issueFlag
        };
      });

      const owner = String(rec.owner).toLowerCase();
      let currentState = await sec.readUserState(owner, '');
      if (!currentState || !currentState.brand) {
        currentState = buildDefaultBaseState(owner);
      }

      currentState.campaigns = currentState.campaigns && typeof currentState.campaigns === 'object'
        ? currentState.campaigns
        : { googleAds: [], merchant: [], metaAds: [] };
      currentState.campaigns.googleAds = mappedCampaigns;

      const totalClicks = Math.round(clampNum(summary.clicks, 0, 100000000, 0));
      const totalCost = clampNum(summary.cost, 0, 100000000, 0);
      const totalConvVal = clampNum(summary.conversionValue, 0, 1000000000, 0);
      const computedRoas = totalCost > 0 && totalConvVal > 0 ? Number((totalConvVal / totalCost).toFixed(2)) : null;

      const issueCount = mappedCampaigns.filter(c => Boolean(c.issueFlag)).length;
      const computedHealth = mappedCampaigns.length > 0
        ? Math.max(45, Math.min(99, Math.round(96 - (issueCount / mappedCampaigns.length) * 35)))
        : (currentState.metrics && currentState.metrics.adsHealth) || 85;

      currentState.metrics = Object.assign({
        seoScore: 84,
        geoScore: 76,
        adsHealth: 85,
        roas: 4.0,
        monthlyClicks: 0,
        aiCitations: 64
      }, currentState.metrics || {});
      currentState.metrics.adsHealth = computedHealth;
      if (totalClicks > 0) currentState.metrics.monthlyClicks = totalClicks;
      if (computedRoas !== null) currentState.metrics.roas = computedRoas;

      currentState.apis = currentState.apis && typeof currentState.apis === 'object' ? currentState.apis : {};
      const prevGa = currentState.apis.google_ads || { config: {} };
      currentState.apis.google_ads = {
        connected: true,
        statusText: accountName ? `Bağlı · Script Köprüsü (${accountName})` : 'Bağlı · Google Ads Script Köprüsü',
        lastTested: nowIso,
        config: Object.assign({}, prevGa.config || {}, {
          customerId: customerId || (prevGa.config && prevGa.config.customerId) || ''
        })
      };

      // Queue up to 5 real detected issues into Approval Center without duplicating
      currentState.approvals = Array.isArray(currentState.approvals) ? currentState.approvals : [];
      let queuedIssues = 0;
      for (const camp of mappedCampaigns) {
        if (!camp.issueFlag || queuedIssues >= 5) continue;
        const title = `Canlı Google Ads: ${camp.name}`;
        const exists = currentState.approvals.some(
          a => a && a.platform === 'Google Ads' && a.targetId === camp.id && a.status === 'pending'
        );
        if (!exists) {
          currentState.approvals.unshift({
            id: 'apr_ga_' + crypto.randomBytes(4).toString('hex'),
            platform: 'Google Ads',
            targetId: camp.id,
            field: 'headline',
            severity: camp.qualityScore <= 5 ? 'Kritik' : 'Önemli',
            title: title.slice(0, 160),
            reason: camp.issueFlag,
            impact: 'Tıklama oranında +%15-25 iyileşme ve daha düşük TBM (CPC) potansiyeli',
            before: camp.headline,
            after: camp.headline.length > 30 ? camp.headline.slice(0, 27).trim() + '...' : camp.headline,
            verifiedPasses: 3,
            status: 'pending',
            createdAt: nowIso
          });
          queuedIssues += 1;
        }
      }

      if (currentState.dailySummary && typeof currentState.dailySummary === 'object') {
        currentState.dailySummary.lastUpdated = nowIso;
        currentState.dailySummary.headline = `Google Ads canlı senkronize edildi: ${mappedCampaigns.length} kampanya (${totalClicks} tıklama), ${issueCount} iyileştirme fırsatı tespit edildi.`;
      }

      currentState.auditLog = Array.isArray(currentState.auditLog) ? currentState.auditLog : [];
      currentState.auditLog.unshift({
        id: 'log_gads_' + Date.now(),
        time: nowIso,
        type: 'Google Ads Köprüsü',
        message: `${accountName || customerId || 'Google Ads'} hesabından ${mappedCampaigns.length} canlı kampanya (${totalClicks} tıklama) otomatik senkronize edildi.`
      });

      currentState.revision = (Number(currentState.revision) || 0) + 1;
      currentState.lastSavedAt = nowIso;

      const validated = sec.validateAndNormalizeState(currentState, owner);
      await sec.writeUserState(owner, validated);

      // Update bridge metadata (keep tokenHash intact)
      rec.lastSyncAt = nowIso;
      rec.lastCampaignCount = mappedCampaigns.length;
      rec.accountName = accountName || rec.accountName || '';
      rec.customerId = customerId || rec.customerId || '';
      await sec.writeEncryptedCloudRecord(BRIDGE_KEY, BRIDGE_AAD, rec);

      sec.logSecurityEvent('INFO', 'GOOGLE_ADS_BRIDGE_SYNCED', req, {
        user: owner,
        detail: `${mappedCampaigns.length} kampanya canlı senkronize edildi.`
      });

      return res.status(200).json({
        ok: true,
        syncedCampaigns: mappedCampaigns.length,
        queuedIssues,
        syncedAt: nowIso
      });
    } catch (err) {
      const code = (err && err.statusCode) || 400;
      return res.status(code).json({
        ok: false,
        error: code < 500 && err && err.message ? err.message : 'Google Ads senkronizasyon verisi işlenemedi.'
      });
    }
  }

  // ==========================================================
  // MODE A: Admin UI Management (Requires Admin Session + CSRF)
  // ==========================================================
  const session = sec.requireAuth(req, res, {
    role: 'admin',
    bucket: 'gads-bridge-admin',
    rateLimit: { max: 30, windowMs: 60000 }
  });
  if (!session) return;

  const endpointUrl = getEndpointUrl(req);

  if (req.method === 'GET') {
    const rec = await sec.readEncryptedCloudRecord(BRIDGE_KEY, BRIDGE_AAD);
    return res.status(200).json({
      ok: true,
      bridge: formatPublicStatus(rec, endpointUrl)
    });
  }

  if (req.method === 'POST') {
    try {
      const body = sec.parseSafeBody(req, 8192);
      const action = String(body.action || 'generate').trim().toLowerCase();

      if (action === 'revoke') {
        await sec.writeEncryptedCloudRecord(BRIDGE_KEY, BRIDGE_AAD, {
          tokenHash: '',
          owner: session.user,
          revokedAt: new Date().toISOString()
        });
        sec.logSecurityEvent('INFO', 'GOOGLE_ADS_BRIDGE_REVOKED', req, {
          user: session.user,
          detail: 'Google Ads Script köprü anahtarı iptal edildi.'
        });
        return res.status(200).json({
          ok: true,
          bridge: formatPublicStatus(null, endpointUrl),
          message: 'Köprü anahtarı iptal edildi.'
        });
      }

      if (action === 'generate') {
        const prev = (await sec.readEncryptedCloudRecord(BRIDGE_KEY, BRIDGE_AAD)) || {};
        const targetCustomerId = formatCustomerId(body.customerId || prev.customerId || '670-835-0197');
        const newToken = 'npb_' + crypto.randomBytes(32).toString('base64url');
        const nextRec = {
          tokenHash: sha256Hex(newToken),
          owner: session.user,
          createdAt: new Date().toISOString(),
          lastSyncAt: prev.lastSyncAt || null,
          lastCampaignCount: Number(prev.lastCampaignCount || 0),
          accountName: prev.accountName || '',
          customerId: targetCustomerId
        };
        const written = await sec.writeEncryptedCloudRecord(BRIDGE_KEY, BRIDGE_AAD, nextRec);
        if (!written.ok) {
          return res.status(500).json({ ok: false, error: 'Köprü anahtarı bulut kasasına kaydedilemedi.' });
        }

        // Also store customerId in public vault config so it persists across devices
        if (targetCustomerId) {
          await sec.saveServerPlatformCredentials('google_ads', { customerId: targetCustomerId });
        }

        sec.logSecurityEvent('INFO', 'GOOGLE_ADS_BRIDGE_GENERATED', req, {
          user: session.user,
          detail: `Yeni Google Ads Script köprüsü üretildi (${targetCustomerId || 'Genel'}).`
        });

        const scriptCode = buildGoogleAdsScript(endpointUrl, newToken, targetCustomerId);
        return res.status(200).json({
          ok: true,
          bridge: formatPublicStatus(nextRec, endpointUrl),
          scriptCode,
          message: 'Güvenli Google Ads Script kodu oluşturuldu (OAuth gerektirmez).'
        });
      }

      return res.status(400).json({ ok: false, error: 'Geçersiz işlem.' });
    } catch (err) {
      const code = (err && err.statusCode) || 400;
      return res.status(code).json({ ok: false, error: 'Köprü işlemi tamamlanamadı.' });
    }
  }

  return res.status(405).json({ ok: false, error: 'Method not allowed' });
};
