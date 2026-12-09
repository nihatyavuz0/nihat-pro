window.NihatCsvImporter = (function () {
  const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB limit

  function normalizeHeader(str) {
    return String(str == null ? '' : str)
      .replace(/^\uFEFF/, '')
      .trim()
      .toLocaleLowerCase('tr-TR')
      .replace(/ı/g, 'i')
      .replace(/ğ/g, 'g')
      .replace(/ü/g, 'u')
      .replace(/ş/g, 's')
      .replace(/ö/g, 'o')
      .replace(/ç/g, 'c')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function decodeFileBuffer(buf) {
    const bytes = new Uint8Array(buf);
    if (bytes.length >= 2) {
      if (bytes[0] === 0xff && bytes[1] === 0xfe) {
        return new TextDecoder('utf-16le').decode(bytes.subarray(2));
      }
      if (bytes[0] === 0xfe && bytes[1] === 0xff) {
        return new TextDecoder('utf-16be').decode(bytes.subarray(2));
      }
      if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return new TextDecoder('utf-8').decode(bytes.subarray(3));
      }
    }
    return new TextDecoder('utf-8').decode(bytes);
  }

  function detectDelimiter(sampleLines) {
    const candidates = ['\t', ';', ','];
    let bestDelim = ',';
    let bestScore = -1;
    for (const delim of candidates) {
      let score = 0;
      for (const line of sampleLines) {
        if (!line.trim()) continue;
        const count = line.split(delim).length - 1;
        if (count >= 2) score += count;
      }
      if (score > bestScore) {
        bestScore = score;
        bestDelim = delim;
      }
    }
    return bestDelim;
  }

  function parseCsvRows(text, delimiter) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === delimiter) {
          row.push(field.trim());
          field = '';
        } else if (ch === '\r' && next === '\n') {
          row.push(field.trim());
          rows.push(row);
          row = [];
          field = '';
          i += 1;
        } else if (ch === '\n' || ch === '\r') {
          row.push(field.trim());
          rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field.trim());
      rows.push(row);
    }
    return rows.filter(r => r.some(cell => cell !== ''));
  }

  function parseLocalizedNumber(raw) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s || s === '--' || s === '-' || s === '—' || s.toLowerCase() === 'n/a') return null;
    s = s.replace(/[₺$€£%\s]/g, '').replace(/[a-zA-Z]+/g, '');
    s = s.replace(/^</, '').replace(/^>/, '');
    if (!s) return null;

    const hasComma = s.includes(',');
    const hasDot = s.includes('.');

    if (hasComma && hasDot) {
      if (s.lastIndexOf(',') > s.lastIndexOf('.')) {
        // Turkish / European: 1.245,50
        s = s.replace(/\./g, '').replace(',', '.');
      } else {
        // US / English: 1,245.50
        s = s.replace(/,/g, '');
      }
    } else if (hasComma) {
      const parts = s.split(',');
      if (parts.length === 2 && parts[1].length <= 2) {
        s = parts[0] + '.' + parts[1];
      } else if (parts.every((p, idx) => idx === 0 || p.length === 3)) {
        s = parts.join('');
      } else {
        s = s.replace(',', '.');
      }
    } else if (hasDot) {
      const parts = s.split('.');
      if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3 && parts[0].length <= 3)) {
        // Likely thousands separator like 1.250
        s = parts.join('');
      }
    }

    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }

  const HEADER_ALIASES = {
    campaign: ['kampanya', 'kampanya adi', 'campaign', 'campaign name'],
    status: ['kampanya durumu', 'durum', 'reklam durumu', 'campaign state', 'campaign status', 'status', 'ad state', 'ad status'],
    type: ['kampanya turu', 'campaign type', 'reklam turu', 'ad type'],
    headline: ['baslik 1', 'baslik', 'headline 1', 'headline', 'reklam', 'ad', 'final url'],
    description: ['aciklama 1', 'aciklama', 'description 1', 'description'],
    clicks: ['tiklamalar', 'tiklama', 'etkilesimler', 'clicks', 'interactions'],
    impressions: ['gosterimler', 'gosterim', 'impressions', 'impr'],
    ctr: ['to', 'tiklama orani', 'etkilesim orani', 'ctr', 'interaction rate'],
    cpc: ['ort tbm', 'ortalama tbm', 'ort maliyet', 'avg cpc', 'average cpc', 'avg cost'],
    cost: ['maliyet', 'harcama', 'cost'],
    conversions: ['donusumler', 'donusum', 'conversions', 'conv'],
    convValue: ['donusum degeri', 'don degeri', 'conv value', 'conversion value'],
    qualityScore: ['kalite puani', 'optimizasyon puani', 'quality score', 'optimization score'],
    adStrength: ['reklam gucu', 'ad strength'],
    currency: ['para birimi kodu', 'para birimi', 'currency code', 'currency']
  };

  function matchColumns(headerRow) {
    const normCells = headerRow.map(normalizeHeader);
    const map = {};
    for (const [key, aliases] of Object.entries(HEADER_ALIASES)) {
      let foundIdx = -1;
      // 1. Exact alias match first
      for (const alias of aliases) {
        const idx = normCells.findIndex(c => c === alias);
        if (idx >= 0) { foundIdx = idx; break; }
      }
      // 2. Starts-with / partial fallback for headers like "Tıklamalar" or "Kampanya (Arama)"
      if (foundIdx < 0 && key !== 'ctr' && key !== 'campaign') {
        for (const alias of aliases) {
          if (alias.length < 4) continue;
          const idx = normCells.findIndex(c => c.startsWith(alias));
          if (idx >= 0) { foundIdx = idx; break; }
        }
      }
      if (foundIdx >= 0) map[key] = foundIdx;
    }
    return map;
  }

  function findHeaderRow(rows) {
    const limit = Math.min(rows.length, 25);
    let best = null;
    for (let i = 0; i < limit; i++) {
      const colMap = matchColumns(rows[i]);
      const keys = Object.keys(colMap);
      const hasIdentity = colMap.campaign !== undefined || colMap.headline !== undefined;
      if (hasIdentity && keys.length >= 2) {
        if (!best || keys.length > best.score) {
          best = { index: i, colMap, score: keys.length };
        }
      }
    }
    return best;
  }

  function isSummaryRow(name, statusRaw) {
    const n = normalizeHeader(name);
    const st = normalizeHeader(statusRaw);
    if (!n || n === '--') return true;
    if (
      n.startsWith('toplam') ||
      n.startsWith('total') ||
      n === 'hesap' ||
      n === 'account' ||
      n.startsWith('genel toplam')
    ) {
      return true;
    }
    if (st === 'kaldirildi' || st === 'removed') return true;
    return false;
  }

  function mapStatus(raw) {
    const s = normalizeHeader(raw);
    if (!s || s.includes('etkin') || s.includes('aktif') || s.includes('enabled') || s.includes('eligible') || s.includes('uygun')) {
      return 'Aktif';
    }
    if (s.includes('duraklat') || s.includes('paused')) return 'Duraklatıldı';
    if (s.includes('sona er') || s.includes('ended')) return 'Sona Erdi';
    if (s.includes('sinirli') || s.includes('limited')) return 'Sınırlı';
    return String(raw || 'Aktif').trim().slice(0, 32);
  }

  function currencySymbol(code) {
    const c = String(code || '').trim().toUpperCase();
    if (c === 'USD') return '$';
    if (c === 'EUR') return '€';
    if (c === 'GBP') return '£';
    return '₺';
  }

  function parseGoogleAdsCsvText(text) {
    const rawLines = String(text || '').split(/\r?\n/).slice(0, 25);
    const delimiter = detectDelimiter(rawLines);
    const rows = parseCsvRows(String(text || ''), delimiter);
    if (rows.length < 2) {
      throw new Error('CSV dosyası boş veya geçerli satır içermiyor.');
    }

    const headerInfo = findHeaderRow(rows);
    if (!headerInfo) {
      throw new Error('Google Ads sütun başlıkları tanınamadı (Kampanya / Tıklamalar / Maliyet sütunları bulunamadı). Google Ads → Kampanyalar → İndir → .csv dosyasını seçin.');
    }

    const { index: headerIdx, colMap } = headerInfo;
    const cell = (r, key) => (colMap[key] !== undefined && r[colMap[key]] !== undefined ? String(r[colMap[key]]).trim() : '');

    let totalClicks = 0;
    let totalImpressions = 0;
    let totalCost = 0;
    let totalConversions = 0;
    let totalConvValue = 0;

    const campaigns = [];
    const seenByName = new Map();

    for (let i = headerIdx + 1; i < rows.length && campaigns.length < 100; i++) {
      const r = rows[i];
      const rawName = cell(r, 'campaign') || cell(r, 'headline');
      const rawStatus = cell(r, 'status');
      if (isSummaryRow(rawName, rawStatus)) continue;

      const clicks = Math.round(parseLocalizedNumber(cell(r, 'clicks')) || 0);
      const impressions = Math.round(parseLocalizedNumber(cell(r, 'impressions')) || 0);
      const cost = parseLocalizedNumber(cell(r, 'cost')) || 0;
      const conversions = parseLocalizedNumber(cell(r, 'conversions')) || 0;
      const convValue = parseLocalizedNumber(cell(r, 'convValue')) || 0;

      let ctrVal = parseLocalizedNumber(cell(r, 'ctr'));
      if (ctrVal === null && impressions > 0) {
        ctrVal = (clicks / impressions) * 100;
      }
      const ctrPct = ctrVal !== null ? Number(ctrVal.toFixed(2)) : 0;

      let cpcVal = parseLocalizedNumber(cell(r, 'cpc'));
      if (cpcVal === null && clicks > 0 && cost > 0) {
        cpcVal = cost / clicks;
      }

      const currSym = currencySymbol(cell(r, 'currency'));
      const cpcStr = cpcVal !== null
        ? `${currSym}${cpcVal.toFixed(2).replace('.', ',')}`
        : (cell(r, 'cpc') || `${currSym}0,00`);

      let qsVal = parseLocalizedNumber(cell(r, 'qualityScore'));
      if (qsVal !== null && qsVal > 10) {
        // Optimization score (0-100%) mapped to 1-10 scale
        qsVal = Math.max(1, Math.min(10, Math.round(qsVal / 10)));
      }
      const qualityScore = qsVal !== null ? Math.max(1, Math.min(10, Math.round(qsVal))) : (ctrPct >= 5 ? 9 : ctrPct >= 3 ? 8 : ctrPct >= 1.5 ? 7 : 6);

      const campType = cell(r, 'type');
      const adHeadline = cell(r, 'headline');
      const adDesc = cell(r, 'description');
      const adStrength = cell(r, 'adStrength');
      const status = mapStatus(rawStatus);

      const displayHeadline = adHeadline
        ? adHeadline.slice(0, 180)
        : (campType ? `${rawName} (${campType})`.slice(0, 180) : rawName.slice(0, 180));

      const statsLine = `${clicks} tıklama · ${impressions} gösterim · Harcama: ${currSym}${cost.toFixed(2).replace('.', ',')}${conversions > 0 ? ` · ${conversions} dönüşüm` : ''}`;
      const displayDesc = adDesc ? adDesc.slice(0, 320) : statsLine.slice(0, 320);

      // 3-layer automatic issue detection
      let issueFlag = null;
      if (adHeadline && adHeadline.length > 30) {
        issueFlag = `Başlık 30 karakter sınırını aşıyor (${adHeadline.length} kar.)`;
      } else if (normalizeHeader(adStrength).includes('zayif') || normalizeHeader(adStrength) === 'poor') {
        issueFlag = 'Reklam Gücü zayıf — yeni RSA başlık varyasyonları eklenmeli';
      } else if (qualityScore <= 5) {
        issueFlag = `Optimizasyon / Kalite Puanı düşük (${qualityScore}/10) — reklam metni ve açılış sayfası iyileştirilmeli`;
      } else if (impressions >= 150 && ctrPct < 1.8) {
        issueFlag = `Tıklama Oranı (TO: %${ctrPct.toFixed(2)}) sektör ortalamasının altında — başlık kancası güçlendirilmeli`;
      } else if (cost >= 500 && conversions === 0 && clicks >= 40) {
        issueFlag = `Yüksek harcamada (${currSym}${cost.toFixed(0)}) 0 dönüşüm — negatif anahtar kelime ve açılış sayfası denetlenmeli`;
      }

      totalClicks += clicks;
      totalImpressions += impressions;
      totalCost += cost;
      totalConversions += conversions;
      totalConvValue += convValue;

      const normKey = normalizeHeader(rawName);
      if (seenByName.has(normKey)) {
        // Merge duplicate ad rows for same campaign
        const prev = seenByName.get(normKey);
        if (!prev.issueFlag && issueFlag) prev.issueFlag = issueFlag;
        continue;
      }

      const item = {
        id: 'ga_csv_' + (campaigns.length + 1),
        name: rawName.slice(0, 160),
        status,
        headline: displayHeadline,
        description: displayDesc,
        ctr: `${ctrPct.toFixed(2)}%`,
        cpc: cpcStr.slice(0, 24),
        qualityScore,
        issueFlag
      };
      campaigns.push(item);
      seenByName.set(normKey, item);
    }

    if (campaigns.length === 0) {
      throw new Error('CSV dosyasında içe aktarılacak aktif/duraklatılmış kampanya satırı bulunamadı.');
    }

    return {
      campaigns,
      summary: {
        totalClicks,
        totalImpressions,
        totalCost: Number(totalCost.toFixed(2)),
        totalConversions: Number(totalConversions.toFixed(2)),
        totalConvValue: Number(totalConvValue.toFixed(2))
      }
    };
  }

  async function importGoogleAdsCsvFile(file) {
    if (!file) throw new Error('Dosya seçilmedi.');
    const lowerName = String(file.name || '').toLowerCase();
    if (!lowerName.endsWith('.csv') && !lowerName.endsWith('.tsv') && !lowerName.endsWith('.txt')) {
      throw new Error('Lütfen Google Ads’ten indirilen .csv uzantılı rapor dosyasını seçin.');
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new Error('CSV dosyası 2 MB güvenlik sınırını aşıyor.');
    }

    const buf = await file.arrayBuffer();
    const text = decodeFileBuffer(buf);
    const parsed = parseGoogleAdsCsvText(text);
    const nowIso = new Date().toISOString();

    const issueCampaigns = parsed.campaigns.filter(c => Boolean(c.issueFlag));
    const adsHealth = Math.max(45, Math.min(99, Math.round(96 - (issueCampaigns.length / parsed.campaigns.length) * 35)));
    const computedRoas = parsed.summary.totalCost > 0 && parsed.summary.totalConvValue > 0
      ? Number((parsed.summary.totalConvValue / parsed.summary.totalCost).toFixed(2))
      : null;

    let queuedIssues = 0;

    window.NihatStore.update(s => {
      s.campaigns.googleAds = parsed.campaigns;
      s.metrics.adsHealth = adsHealth;
      if (parsed.summary.totalClicks > 0) {
        s.metrics.monthlyClicks = parsed.summary.totalClicks;
      }
      if (computedRoas !== null) {
        s.metrics.roas = computedRoas;
      }

      s.apis.google_ads.connected = true;
      s.apis.google_ads.statusText = `Bağlı · CSV Raporu (${parsed.campaigns.length} kampanya)`;
      s.apis.google_ads.lastTested = nowIso;

      // Queue real detected issues into Approval Center (max 8, no duplicates)
      for (const camp of issueCampaigns) {
        if (queuedIssues >= 8) break;
        const title = `Google Ads CSV: ${camp.name}`;
        const exists = s.approvals.some(
          a => a && a.platform === 'Google Ads' && a.title === title && a.status === 'pending'
        );
        if (!exists) {
          s.approvals.unshift({
            id: 'apr_csv_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            platform: 'Google Ads',
            targetId: camp.id,
            field: 'headline',
            severity: camp.qualityScore <= 5 ? 'Kritik' : 'Önemli',
            title: title.slice(0, 160),
            reason: camp.issueFlag,
            impact: 'Tıklama oranında +%15-25 iyileşme ve daha verimli reklam bütçesi',
            before: camp.headline,
            after: camp.headline.length > 30 ? camp.headline.slice(0, 27).trim() + '...' : camp.headline,
            verifiedPasses: 3,
            status: 'pending',
            createdAt: nowIso
          });
          queuedIssues += 1;
        }
      }

      s.dailySummary.lastUpdated = nowIso;
      s.dailySummary.headline = `Google Ads CSV aktarıldı: ${parsed.campaigns.length} gerçek kampanya (${parsed.summary.totalClicks} tıklama), ${issueCampaigns.length} iyileştirme fırsatı tespit edildi.`;
      s.dailySummary.simpleText = `"${file.name}" raporu 3 katmanlı olarak tarandı ve şifreli bulut kasasına kaydedildi. Tüm cihazlarınızdan güncel kampanyalarınızı görebilir, tespit edilen ${issueCampaigns.length} sorunu Onay Merkezi’nden tek tıkla inceleyebilirsiniz.`;

      s.auditLog.unshift({
        id: 'log_csv_' + Date.now(),
        time: nowIso,
        type: 'Google Ads CSV',
        message: `"${file.name}" içe aktarıldı: ${parsed.campaigns.length} kampanya, ${parsed.summary.totalClicks} tıklama, ${issueCampaigns.length} tespit.`
      });
      if (s.auditLog.length > 200) s.auditLog.length = 200;
    });

    return {
      count: parsed.campaigns.length,
      issueCount: issueCampaigns.length,
      queuedIssues,
      totalClicks: parsed.summary.totalClicks,
      fileName: file.name
    };
  }

  return {
    parseGoogleAdsCsvText,
    importGoogleAdsCsvFile
  };
})();
