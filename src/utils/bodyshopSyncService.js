import { supabase, isReceiveDateCompleted } from './supabaseClient';

export const normalizeLocationName = (loc) => {
  if (!loc) return '';
  const str = String(loc).trim();
  const lower = str.toLowerCase();
  if (lower.includes('vastral')) return 'Vastral';
  if (lower.includes('bopal')) return 'Bopal';
  if (lower.includes('shela')) return 'Shela';
  if (lower.includes('surat')) return 'Surat';
  if (lower.includes('nexa')) return 'Nexa';
  if (lower.includes('changodar')) return 'Changodar';
  if (lower.includes('chiloda')) return 'Chiloda';
  if (lower.includes('detroj')) return 'Detroj';
  return str.charAt(0).toUpperCase() + str.slice(1);
};

export const cleanPartNo = (str) => String(str || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();

export const addPnVariants = (set, rawStr) => {
  if (!rawStr) return;
  const raw = String(rawStr).trim().toUpperCase();
  if (!raw) return;
  set.add(raw);

  const clean = cleanPartNo(raw);
  if (clean) set.add(clean);

  // If part number contains hyphen with base length >= 8 (e.g. 82801M66L01-5PK)
  if (raw.includes('-')) {
    const parts = raw.split('-');
    if (parts[0].length >= 8) {
      set.add(parts[0].trim());
      const cleanBase = cleanPartNo(parts[0]);
      if (cleanBase) set.add(cleanBase);
    }
  }

  // If clean string has Maruti 3-char color suffix attached (total length 13 or 14)
  if (clean.length === 13 || clean.length === 14) {
    const baseWithoutColor = clean.slice(0, clean.length - 3);
    set.add(baseWithoutColor);
  }
};

/**
 * Direct Live Sync from Bodyshop Tracking Supabase Database
 * Fetches Extranet Dispatches, Part Master Bin Locations & Descriptions, and PNA/Jobcards
 * directly from Bodyshop tables (dispatch_status, dispatch_detail, part_master, jobcards).
 * 
 * @param {string} locationName - Target location (e.g. 'Vastral', 'Bopal', 'Nexa', etc.)
 */
export const fetchBodyshopLiveData = async (locationName = 'Vastral') => {
  if (!supabase) {
    throw new Error('Supabase client is not configured.');
  }

  const targetLoc = normalizeLocationName(locationName) || 'Vastral';
  const normTarget = targetLoc.toLowerCase().replace('store', '').trim();
  const isAll = normTarget === 'all' || normTarget === 'main' || normTarget === 'master';

  try {
    // 1. Fetch Extranet Dispatches globally to guarantee zero query failure
    const [ddRes, dsRes] = await Promise.all([
      supabase.from('dispatch_detail').select('*'),
      supabase.from('dispatch_status').select('*')
    ]);

    if (ddRes.error) throw new Error('dispatch_detail fetch error: ' + ddRes.error.message);
    if (dsRes.error) throw new Error('dispatch_status fetch error: ' + dsRes.error.message);

    const filterByLoc = (r) => {
      if (isAll) return true;
      const l = String(r.location || '').toLowerCase();
      return l.includes(normTarget) || normTarget.includes(l);
    };

    const rawDispatchDetails = (ddRes.data || []).filter(filterByLoc);
    const rawDispatchStatus = (dsRes.data || []).filter(filterByLoc);

    // Extract all candidate part number variations (exact with hyphens, clean, base without color codes)
    const uniquePnSet = new Set();
    rawDispatchDetails.forEach(row => {
      addPnVariants(uniquePnSet, row.part_number || row.part_num);
    });

    const targetPartNumbers = Array.from(uniquePnSet);

    // 2. Fetch Part Master in small chunks to prevent HTTP 414 / GET URL limits
    let pmData = [];
    if (targetPartNumbers.length > 0) {
      const chunkSize = 80;
      for (let i = 0; i < targetPartNumbers.length; i += chunkSize) {
        const chunk = targetPartNumbers.slice(i, i + chunkSize);
        const { data: chunkPm, error: pmErr } = await supabase
          .from('part_master')
          .select('part_num, bin_location, part_desc, location')
          .in('part_num', chunk);
        if (chunkPm) pmData.push(...chunkPm);
      }
    }

    const pmMap = new Map();

    const setPmEntry = (key, rowLoc, rawBin, desc) => {
      if (!key) return;
      const normalizedKey = String(key).trim().toUpperCase();
      if (!pmMap.has(normalizedKey)) {
        pmMap.set(normalizedKey, { bin: 'N/A', desc: '' });
      }
      const entry = pmMap.get(normalizedKey);

      // Description fallback from any location if not set yet
      if (!entry.desc && desc) {
        entry.desc = desc;
      }

      // STRICT BIN ISOLATION:
      // Bin is ONLY accepted from the user's target store location.
      // Under no circumstance will another store's bin be accepted.
      const isTargetLoc = isAll ? true : (rowLoc === targetLoc);
      if (isTargetLoc) {
        if (desc) entry.desc = desc; // Target store description takes priority
        const isValidBin = rawBin && 
          rawBin.toUpperCase() !== 'NA' && 
          rawBin.toUpperCase() !== 'N/A' && 
          rawBin !== '-' && 
          rawBin.toUpperCase() !== 'NOBIN' &&
          rawBin.toLowerCase() !== 'null' &&
          rawBin.toLowerCase() !== 'undefined';
        if (isValidBin) {
          entry.bin = rawBin;
        }
      }
    };

    pmData.forEach(row => {
      const rawPn = String(row.part_num || row.part_number || '').trim().toUpperCase();
      if (!rawPn) return;
      const cleanPn = cleanPartNo(rawPn);
      const rowLoc = normalizeLocationName(row.location);
      const rawBin = String(row.bin_location || '').trim();
      const desc = String(row.part_desc || row.description || row.part_name || '').trim();

      // Index by raw (e.g. 82801M66L01-5PK) and clean (e.g. 82801M66L015PK)
      setPmEntry(rawPn, rowLoc, rawBin, desc);
      setPmEntry(cleanPn, rowLoc, rawBin, desc);

      // If part has hyphen with base length >= 8
      if (rawPn.includes('-')) {
        const parts = rawPn.split('-');
        if (parts[0].length >= 8) {
          setPmEntry(parts[0].trim(), rowLoc, rawBin, desc);
          setPmEntry(cleanPartNo(parts[0]), rowLoc, rawBin, desc);
        }
      }

      // If clean string has 3-char color suffix
      if (cleanPn.length === 13 || cleanPn.length === 14) {
        const baseWithoutColor = cleanPn.slice(0, cleanPn.length - 3);
        setPmEntry(baseWithoutColor, rowLoc, rawBin, desc);
      }
    });

    const getPartMasterInfo = (rawStr) => {
      if (!rawStr) return { bin: 'N/A', desc: '' };
      const raw = String(rawStr).trim().toUpperCase();
      const clean = cleanPartNo(raw);

      const candidates = [raw, clean];

      if (raw.includes('-')) {
        const parts = raw.split('-');
        if (parts[0].length >= 8) {
          candidates.push(parts[0].trim());
          candidates.push(cleanPartNo(parts[0]));
        }
      }

      if (clean.length === 13 || clean.length === 14) {
        candidates.push(clean.slice(0, clean.length - 3));
      }

      let bin = 'N/A';
      let desc = '';

      for (const k of candidates) {
        const entry = pmMap.get(k);
        if (entry) {
          if (!desc && entry.desc) desc = entry.desc;
          if (bin === 'N/A' && entry.bin && entry.bin !== 'N/A') {
            bin = entry.bin;
          }
        }
      }

      return { bin, desc };
    };

    // 3. Fetch Jobcards for Urgent Vehicle tracking (unreceived PNA parts)
    const { data: jcData } = await supabase
      .from('jobcards')
      .select('part_number, vehicle_no, model, part_qty, remarks, status, receive_date, issue_date, location')
      .limit(10000);

    const filteredJc = (jcData || []).filter(filterByLoc);

    const urgentMap = new Map();
    filteredJc.forEach(row => {
      const isReceived = isReceiveDateCompleted(row.receive_date);
      const isIssued = isReceiveDateCompleted(row.issue_date);
      const st = String(row.status || '').trim().toLowerCase();

      if (isReceived || isIssued || st.includes('receive') || st.includes('issued') || st.includes('completed')) {
        return;
      }

      const rawPn = String(row.part_number || '').trim().toUpperCase();
      const cleanPn = cleanPartNo(rawPn);
      const vehNo = String(row.vehicle_no || '').trim();
      const model = String(row.model || '').trim();

      let partQty = 1;
      if (row.part_qty !== undefined && row.part_qty !== null && row.part_qty !== '') {
        const val = Number(row.part_qty);
        if (!isNaN(val) && val > 0) partQty = val;
      } else if (row.remarks) {
        const m = String(row.remarks).match(/Qty:\s*([0-9]+)/i);
        if (m && m[1]) {
          const parsed = parseInt(m[1], 10);
          if (!isNaN(parsed) && parsed > 0) partQty = parsed;
        }
      }
      const qty = String(partQty);

      if (rawPn && vehNo) {
        const addUrgent = (k) => {
          if (!k) return;
          if (!urgentMap.has(k)) urgentMap.set(k, []);
          const existing = urgentMap.get(k);
          const isDuplicate = existing.some(item => item.vehicleNo === vehNo && item.model === model);
          if (!isDuplicate) {
            existing.push({ vehicleNo: vehNo, model, qty });
          }
        };

        addUrgent(rawPn);
        addUrgent(cleanPn);
        if (rawPn.includes('-')) {
          const parts = rawPn.split('-');
          if (parts[0].length >= 8) {
            addUrgent(parts[0].trim());
            addUrgent(cleanPartNo(parts[0]));
          }
        }
        if (cleanPn.length === 13 || cleanPn.length === 14) {
          addUrgent(cleanPn.slice(0, cleanPn.length - 3));
        }
      }
    });

    // 4. Enrich parts list from dispatch_detail
    const enrichedParts = rawDispatchDetails.map(row => {
      const rawPn = String(row.part_number || row.part_num || '').trim().toUpperCase();
      const cleanPn = cleanPartNo(rawPn);
      const invNo = String(row.invoice_no || '').trim();
      if (!rawPn || !invNo) return null;

      const containerNo = String(row.container_no || row.box_no || '').trim();
      const shipLPNo = String(row.ship_lp_no || '').trim();
      const qty = Number(row.dispatch_qty || row.qty || 0);

      const pmInfo = getPartMasterInfo(rawPn);
      const desc = pmInfo?.desc || String(row.part_desc || row.description || row.part_name || 'N/A').trim();
      const bin = pmInfo?.bin || 'N/A';

      // Check urgent candidates
      const urgentCandidates = [rawPn, cleanPn];
      if (rawPn.includes('-')) {
        const parts = rawPn.split('-');
        if (parts[0].length >= 8) {
          urgentCandidates.push(parts[0].trim());
          urgentCandidates.push(cleanPartNo(parts[0]));
        }
      }
      if (cleanPn.length === 13 || cleanPn.length === 14) {
        urgentCandidates.push(cleanPn.slice(0, cleanPn.length - 3));
      }

      let isUrgent = false;
      let urgentDetails = [];
      for (const k of urgentCandidates) {
        if (urgentMap.has(k)) {
          isUrgent = true;
          urgentDetails = urgentMap.get(k);
          break;
        }
      }

      return {
        partNumber: rawPn,
        description: desc,
        invoiceNumber: invNo,
        containerNo: containerNo,
        shipLPNo: shipLPNo,
        qty: qty,
        binLocation: bin,
        gatePass: String(row.gate_pass || '').trim(),
        isUrgent: isUrgent,
        urgentDetails: urgentDetails
      };
    }).filter(Boolean);

    // 5. Build shipments list from DS and DD
    const dsMap = new Map();
    rawDispatchStatus.forEach(row => {
      const invNo = String(row.invoice_no || row.fin_ctrl_no || '').trim();
      if (invNo) dsMap.set(invNo, row);
    });

    const allInvoiceNos = new Set([
      ...rawDispatchStatus.map(r => String(r.invoice_no || r.fin_ctrl_no || '').trim()),
      ...rawDispatchDetails.map(r => String(r.invoice_no || '').trim())
    ]);
    allInvoiceNos.delete('');

    const shipments = Array.from(allInvoiceNos).map(invNo => {
      const dsRow = dsMap.get(invNo) || {};
      const shipmentParts = enrichedParts.filter(p => p.invoiceNumber === invNo);
      const boxSet = new Set();
      shipmentParts.forEach(p => {
        const boxId = p.containerNo || p.shipLPNo;
        if (boxId) boxSet.add(boxId);
      });

      return {
        invoiceNo: invNo,
        trackingNo: String(dsRow.goods_receipt_no || dsRow.tracking_no || dsRow.goods_receipt || '').trim(),
        truckNo: String(dsRow.truck_no || '').trim(),
        gatePass: String(dsRow.gate_pass_no || dsRow.gate_pass || '').trim(),
        transporter: String(dsRow.transporter || '').trim(),
        location: String(dsRow.location || targetLoc).trim(),
        totalBoxes: boxSet.size,
        boxes: Array.from(boxSet),
        totalParts: shipmentParts.reduce((acc, p) => acc + p.qty, 0)
      };
    });

    return {
      shipments,
      parts: enrichedParts,
      totalPartsCount: enrichedParts.length,
      totalShipmentsCount: shipments.length
    };
  } catch (error) {
    console.error('Error syncing live Bodyshop data:', error);
    throw error;
  }
};
