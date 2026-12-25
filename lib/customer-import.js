const crypto = require('crypto');
const {
  greeting,
  carLines,
  carPhrase,
  formatDisplayDate,
  reminderQueueDate,
  buildReminderText,
} = require('./message-templates');

const MAIN_SERVICE_DEFINITIONS = [
  { name: 'Ceramic Coating', code: 'CeramicCoating', bullet: 'Ceramic Coating' },
  { name: 'Graphene Coating', code: 'Coating', bullet: 'Graphene Coating' },
  { name: 'Borophene Coating', code: 'BoropheneCoating', bullet: 'Borophene Coating' },
  { name: 'PPF', code: 'PPF', bullet: 'Paint Protection Film (PPF)' },
  { name: 'Car Wrapping', code: 'Wrap', bullet: 'Car Wrapping' },
];

const BUSINESS_NAME = 'KPCustom Detailing Studio';

function cleanText(val) {
  return String(val ?? '').replace(/\s+/g, ' ').trim();
}

function parseCustomerNameAndCompany(rawName) {
  const cleaned = cleanText(rawName);
  if (!cleaned) return { name: '', company_name: '' };

  const match = cleaned.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (match) {
    return {
      name: cleanText(match[1]),
      company_name: cleanText(match[2]),
    };
  }
  return { name: cleaned, company_name: '' };
}

function normalizeIndianPhone(rawPhone) {
  const digits = String(rawPhone ?? '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) {
    return `91${digits}`;
  }
  if (digits.length === 11 && /^0[6-9]\d{9}$/.test(digits)) {
    return `91${digits.slice(1)}`;
  }
  if (digits.length === 12 && /^91[6-9]\d{9}$/.test(digits)) {
    return digits;
  }
  return '';
}

function formatIndianPhoneDisplay(normalizedPhone) {
  const digits = String(normalizedPhone || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`;
  }
  if (digits.length === 10) {
    return `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
  }
  return '';
}

function classifyServices(rawService) {
  const detail = cleanText(rawService);
  if (!detail) {
    return {
      serviceCode: '',
      services: [],
      serviceDetail: '',
      displayService: '',
    };
  }

  const matched = [];
  const hasBorophene = /\bborophene\b/i.test(detail);
  const hasGraphene = /\bgraphene\b|\bgra\.?\s*matrix\b/i.test(detail);
  const hasCeramic = /\bceramic\b|\bcera\b/i.test(detail);
  const hasPpf = /\bppf\b|paint\s+protection\s+film/i.test(detail);
  const hasWrap = /\bwrap(?:ping|s)?\b/i.test(detail);
  const hasGenericCoating = /\bcoating\b/i.test(detail);

  if (hasCeramic || (hasGenericCoating && !hasGraphene && !hasBorophene)) {
    matched.push(MAIN_SERVICE_DEFINITIONS[0]); // Ceramic Coating
  }
  if (hasGraphene) {
    matched.push(MAIN_SERVICE_DEFINITIONS[1]); // Graphene Coating
  }
  if (hasBorophene) {
    matched.push(MAIN_SERVICE_DEFINITIONS[2]); // Borophene Coating
  }
  if (hasPpf) {
    matched.push(MAIN_SERVICE_DEFINITIONS[3]); // PPF
  }
  if (hasWrap) {
    matched.push(MAIN_SERVICE_DEFINITIONS[4]); // Car Wrapping
  }

  if (matched.length > 0) {
    return {
      serviceCode: matched[0].code,
      services: matched.map((m) => m.name),
      serviceDetail: detail,
      displayService: matched.map((m) => m.name).join(', '),
    };
  }

  // Fallback when non-empty Excel cell names a brand/treatment (e.g., "CarPro", "3M Black") without guessing
  return {
    serviceCode: detail,
    services: [],
    serviceDetail: detail,
    displayService: detail,
  };
}

function parseCareTenure(rawTenure) {
  const raw = cleanText(rawTenure);
  if (!raw || /^(one[\s-]*time|1[\s-]*time|no\s+annual\b)/i.test(raw)) {
    return { years: 0, careTenureRaw: raw };
  }
  const m = raw.match(/^(\d+)\s*years?\b/i);
  if (m) {
    const yrs = Math.max(0, Math.min(20, Number.parseInt(m[1], 10) || 0));
    return { years: yrs, careTenureRaw: raw };
  }
  return { years: 0, careTenureRaw: raw };
}

function formatServiceListForMessage(services, serviceDetail, vehicle) {
  const items = Array.isArray(services) && services.length ? services : serviceDetail ? [serviceDetail] : [];
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  if (items.length > 2) return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
  return vehicle ? `your ${vehicle} detailing service` : 'our car detailing services';
}

function buildExcelWelcomeMessage({
  name,
  company_name,
  services,
  serviceDetail,
  vehicle,
  plate,
  years = 0,
  nextDue = '',
}) {
  const hasCompany = Boolean(cleanText(company_name));
  const servicePhrase = formatServiceListForMessage(services, serviceDetail, '');
  const companySuffix = hasCompany ? ` at ${cleanText(company_name)}` : '';
  const hasServiceItems = (Array.isArray(services) && services.length) || cleanText(serviceDetail);
  const car = carPhrase(vehicle, plate);

  const lines = [
    greeting(name),
    ``,
    `Greetings from *${BUSINESS_NAME}*!`,
    ``,
    hasServiceItems
      ? `We are pleased to have served you with *${servicePhrase}* for ${car}${companySuffix}.`
      : `We are pleased to have served you with ${car === 'your car' ? 'our car detailing services' : `detailing for ${car}`}${companySuffix}.`,
  ];

  const details = carLines(vehicle, plate);
  if (hasServiceItems) details.push(`• *Service:* ${servicePhrase}`);
  if (years > 0) {
    details.push(`• *Annual Maintenance Plan:* ${years} Year${years === 1 ? '' : 's'}`);
    if (nextDue) details.push(`• *Next Annual Maintenance Due:* ${formatDisplayDate(nextDue)}`);
  }
  if (details.length) lines.push(``, ...details);

  if (years > 0 && nextDue) {
    lines.push(``, `We will send you a reminder 7 days before your annual maintenance service.`);
  }

  lines.push(
    ``,
    `We also provide premium car protection and detailing services, including:`,
    ``,
    `• Ceramic Coating`,
    `• Graphene Coating`,
    `• Borophene Coating`,
    `• Paint Protection Film (PPF)`,
    `• Car Wrapping`,
    ``,
    `Thank you for choosing us. We look forward to serving you again!`,
    ``,
    `Warm regards,`,
    `*Team ${BUSINESS_NAME}*`
  );
  return lines.join('\n');
}

function addYearsIso(isoDate, yearsOffset) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || ''))) return '';
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return '';
  const m = d.getUTCMonth();
  d.setUTCFullYear(d.getUTCFullYear() + yearsOffset);
  if (d.getUTCMonth() !== m) d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
}

function shiftDaysIso(isoDate, offsetDays) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(isoDate || ''))) return '';
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

function prepareExcelImport(rawCustomerRows, todayIso) {
  const allRows = Array.isArray(rawCustomerRows) ? rawCustomerRows : [];
  const totalInExcel = allRows.length;
  const skippedFirstThree = allRows.slice(0, 3).map((r) => ({
    srNo: cleanText(r.srNo ?? r.A),
    rawName: cleanText(r.customerName ?? r.B),
    phone: cleanText(r.mobileNumber ?? r.C),
  }));

  const remaining = allRows.slice(3);
  const blankRowsSkipped = [];
  const exactDuplicatesSkipped = [];
  const seenExactKeys = new Set();
  const seenPhones = new Set();

  const jobs = [];
  const messages = [];
  const reportRows = [];

  let missingNameCount = 0;
  let missingOrInvalidPhoneCount = 0;
  let validPhoneRowCount = 0;
  let uniqueValidPhoneCount = 0;
  let duplicatePhoneCount = 0;
  let reminderMessageCount = 0;

  const baseTs = Date.now();

  remaining.forEach((row, index) => {
    const srNo = cleanText(row.srNo ?? row.A);
    const rawName = cleanText(row.customerName ?? row.B);
    const rawPhone = cleanText(row.mobileNumber ?? row.C);
    const vehicle = cleanText(row.vehicleModel ?? row.D);
    const plate = cleanText(row.registrationPlate ?? row.E).toUpperCase();
    const rawService = cleanText(row.serviceProduct ?? row.F);
    const date = cleanText(row.completionDate ?? row.G);
    const rawTenure = cleanText(row.careTenure ?? row.H);
    const notes = cleanText(row.notes ?? row.I).slice(0, 400);

    const hasAnyDetail = Boolean(
      rawName || rawPhone || vehicle || plate || rawService || date || rawTenure || notes
    );
    if (!hasAnyDetail) {
      blankRowsSkipped.push({ srNo });
      return;
    }

    const { name, company_name } = parseCustomerNameAndCompany(rawName);
    const phone = normalizeIndianPhone(rawPhone);
    const svc = classifyServices(rawService);
    const { years, careTenureRaw } = parseCareTenure(rawTenure);

    const exactKey = [
      name.toLowerCase(),
      company_name.toLowerCase(),
      phone,
      vehicle.toLowerCase(),
      plate,
      svc.serviceDetail.toLowerCase(),
      date,
    ].join('|');
    if (seenExactKeys.has(exactKey)) {
      exactDuplicatesSkipped.push({ srNo, name, phone, vehicle });
      return;
    }
    seenExactKeys.add(exactKey);

    if (!name) missingNameCount += 1;

    let isDuplicatePhone = false;
    let whatsappStatus = 'Skipped (No Valid Number)';
    let consent = false;

    if (!phone) {
      missingOrInvalidPhoneCount += 1;
      whatsappStatus = 'Skipped (No Valid Number)';
      consent = false;
    } else {
      validPhoneRowCount += 1;
      if (seenPhones.has(phone)) {
        duplicatePhoneCount += 1;
        isDuplicatePhone = true;
        whatsappStatus = 'Skipped (Duplicate Number)';
        consent = false;
      } else {
        seenPhones.add(phone);
        uniqueValidPhoneCount += 1;
        whatsappStatus = 'Pending';
        consent = true;
      }
    }

    const jobId = crypto.randomUUID();
    const maintenance = [];
    for (let yr = 1; yr <= years; yr++) {
      const due = addYearsIso(date, yr);
      if (due) maintenance.push({ due, completed: false });
    }

    const createdAt = new Date(baseTs + index).toISOString();
    const job = {
      id: jobId,
      excelSrNo: srNo,
      name,
      company_name,
      phone,
      vehicle,
      plate,
      service: svc.serviceCode,
      services: svc.services,
      serviceDetail: svc.serviceDetail,
      date,
      years,
      careTenureRaw,
      consent,
      whatsapp_status: whatsappStatus,
      maintenance,
      importedFromExcel: true,
      createdAt,
    };
    if (notes) job.customMessage = notes;
    jobs.push(job);

    if (phone && !isDuplicatePhone) {
      const upcoming = maintenance.filter((m) => !todayIso || m.due >= todayIso);
      const welcomeText = buildExcelWelcomeMessage({
        name,
        company_name,
        services: svc.services,
        serviceDetail: svc.serviceDetail,
        vehicle,
        plate,
        years,
        nextDue: upcoming.length ? upcoming[0].due : '',
      });
      messages.push({
        id: crypto.randomUUID(),
        jobId,
        phone,
        customerName: name,
        company_name,
        due: todayIso,
        text: welcomeText,
        status: 'pending',
        isCampaignWelcome: true,
        createdAt,
      });

      // Annual maintenance reminders, 7 days before each upcoming visit.
      const serviceLabel = svc.displayService || svc.serviceDetail || '';
      maintenance.forEach((m, idx) => {
        const queueOn = reminderQueueDate(m.due, todayIso);
        if (!queueOn) return;
        messages.push({
          id: crypto.randomUUID(),
          jobId,
          phone,
          due: queueOn,
          text: buildReminderText({
            name,
            vehicle,
            plate,
            serviceLabel,
            years,
            yearNum: idx + 1,
            due: m.due,
          }),
          status: 'pending',
          createdAt: new Date(baseTs + index + (idx + 1) / 100).toISOString(),
        });
        reminderMessageCount += 1;
      });
    }

    reportRows.push({
      srNo,
      customerName: name,
      companyName: company_name,
      mobileNumber: phone ? formatIndianPhoneDisplay(phone) : rawPhone,
      normalizedPhone: phone,
      vehicle,
      plate,
      service: svc.displayService || svc.serviceDetail || '',
      rawService: svc.serviceDetail,
      databaseStatus: 'Imported',
      whatsappStatus,
      jobId,
    });
  });

  return {
    stats: {
      totalInExcel,
      skippedFirstThreeCount: skippedFirstThree.length,
      skippedFirstThree,
      blankRowsSkippedCount: blankRowsSkipped.length,
      blankRowsSkipped,
      exactDuplicatesSkippedCount: exactDuplicatesSkipped.length,
      totalImported: jobs.length,
      missingNameCount,
      missingOrInvalidPhoneCount,
      validPhoneRowCount,
      uniqueValidPhoneCount,
      duplicatePhoneCount,
      queuedWelcomeMessages: messages.length - reminderMessageCount,
      queuedReminderMessages: reminderMessageCount,
    },
    jobs,
    messages,
    reportRows,
  };
}

module.exports = {
  parseCustomerNameAndCompany,
  normalizeIndianPhone,
  formatIndianPhoneDisplay,
  classifyServices,
  parseCareTenure,
  buildExcelWelcomeMessage,
  prepareExcelImport,
};
