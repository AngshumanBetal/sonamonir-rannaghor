import crypto from 'node:crypto';
import nodemailer from 'nodemailer';
import { getSetting } from '../db.js';
import { fmtInr, formatDisplayDate, formatMonthLabel, isValidEmail, normalizeEmail, nowIstStr } from '../utils/helpers.js';
import { hashPassword, verifyPassword } from '../utils/password.js';

const OTP_EXPIRY_SECONDS = 300;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 30;

export async function getGmailSmtpConfig(db) {
  const envSender = normalizeEmail(process.env.GMAIL_SENDER_EMAIL);
  const envPass = String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  if (envSender && envPass) return { sender: envSender, appPass: envPass, source: 'environment' };

  if (db) {
    const dbSender = normalizeEmail(await getSetting(db, 'gmail_sender_email', ''));
    const dbPass = String(await getSetting(db, 'gmail_app_password', '')).replace(/\s+/g, '');
    if (dbSender && dbPass) return { sender: dbSender, appPass: dbPass, source: 'saved' };
  }
  return { sender: '', appPass: '', source: 'none' };
}

export async function isGmailOtpConfigured(db) {
  const { sender, appPass } = await getGmailSmtpConfig(db);
  return Boolean(sender && appPass);
}

export async function isAutoEmailEnabled(db) {
  return (await getSetting(db, 'auto_email_enabled', '0')) === '1';
}

export function buildEmailHtml(title, eyebrow, bodyHtml) {
  return `
    <div style="font-family: Arial, sans-serif; background:#FDF9F2; padding:24px; color:#1C1C18;">
      <div style="max-width:540px; margin:0 auto; background:#FFFFFF; border:1px solid #C1C8C2; border-radius:14px; padding:24px;">
        <p style="margin:0 0 4px; font-size:12px; font-weight:700; color:#A13F23; text-transform:uppercase; letter-spacing:1px;">
          Sonamonir Rannaghor · ${eyebrow}
        </p>
        <h2 style="margin:0 0 12px; color:#012D1D; font-family:Georgia, serif;">${title}</h2>
        ${bodyHtml}
        <hr style="border:none; border-top:1px solid #E6E2DB; margin:20px 0 12px;">
        <p style="margin:0; font-size:12px; color:#414844;">
          Sonamonir Rannaghor (সোনামণির রান্নাঘর) · Home-style Bengali Tiffin &amp; Meal Portal
        </p>
      </div>
    </div>
  `;
}

export function renderBillEmailPreview(customerName, billingMonth, bal) {
  const mLabel = billingMonth ? formatMonthLabel(billingMonth) : 'Current Statement';
  const subject = `Sonamonir Rannaghor — Monthly Meal Bill (${mLabel})`;
  const body = `
    <p style="margin:0 0 12px;">Hello <strong>${customerName}</strong>,</p>
    <p style="margin:0 0 14px; color:#414844;">Here is your meal billing summary for <strong>${mLabel}</strong>:</p>
    <table style="width:100%; border-collapse:collapse; margin-bottom:16px; font-size:14px;">
      <tr><td style="padding:8px; border:1px solid #C1C8C2;">Total Meal Charges</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right;"><strong>${fmtInr(bal.meal_charges || 0)}</strong></td></tr>
      <tr><td style="padding:8px; border:1px solid #C1C8C2;">Total Verified Paid</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right;"><strong>${fmtInr(bal.verified_paid || 0)}</strong></td></tr>
      <tr><td style="padding:8px; border:1px solid #C1C8C2;">Outstanding Due</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right; color:#A13F23;"><strong>${fmtInr(bal.due || 0)}</strong></td></tr>
      <tr><td style="padding:8px; border:1px solid #C1C8C2;">Advance Credit</td><td style="padding:8px; border:1px solid #C1C8C2; text-align:right; color:#1B5E3A;"><strong>${fmtInr(bal.advance || 0)}</strong></td></tr>
    </table>
  `;
  return { subject, html: buildEmailHtml(`Monthly Bill — ${mLabel}`, 'Monthly Statement', body) };
}

export function buildWhatsappBillShareUrl(customerName, bal, billingMonth = '') {
  const mLabel = billingMonth ? formatMonthLabel(billingMonth) : 'All Months';
  const text = [
    `*Sonamonir Rannaghor — Meal Bill (${mLabel})*`,
    `Customer: ${customerName}`,
    `Total Meal Charges: ${fmtInr(bal.meal_charges || 0)}`,
    `Verified Paid: ${fmtInr(bal.verified_paid || 0)}`,
    `Outstanding Due: ${fmtInr(bal.due || 0)}`,
    `Advance Credit: ${fmtInr(bal.advance || 0)}`,
  ].join('\n');
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

async function sendViaGmail(sender, appPass, mailOpts) {
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user: sender, pass: appPass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
  });
  await transporter.sendMail({
    from: `Sonamonir Rannaghor <${sender}>`,
    ...mailOpts,
  });
}

export async function sendGmailOtpEmail(sender, appPass, recipient, otpCode, fullName, role) {
  const roleLabel = role === 'manager' ? 'Manager' : 'Customer';
  const html = buildEmailHtml(
    'Your Login OTP',
    `${roleLabel} Login`,
    `<p style="margin:0 0 16px; color:#414844;">Hello <strong>${fullName}</strong>, use the 6-digit code below to sign in:</p>
     <div style="background:#F7F3EC; border:1px dashed #012D1D; border-radius:10px; padding:16px; text-align:center; font-size:28px; font-weight:700; letter-spacing:6px; color:#012D1D;">${otpCode}</div>
     <p style="margin:16px 0 0; font-size:12px; color:#414844;">This code is valid for 5 minutes. If you did not request this login, you can ignore this email.</p>`
  );
  await sendViaGmail(sender, appPass, {
    to: recipient,
    subject: `Sonamonir Rannaghor — Your Login OTP: ${otpCode}`,
    text: `Hello ${fullName},\n\nYour OTP for Sonamonir Rannaghor (${roleLabel} Portal) is: ${otpCode}\n\nValid for 5 minutes.`,
    html,
  });
}

export async function createAndSendOtp(db, userRow, expectedRole, enforceCooldown = true) {
  const { sender, appPass } = await getGmailSmtpConfig(db);
  if (!sender || !appPass) {
    return {
      ok: false,
      message: 'Gmail OTP is not configured yet. Ask the manager to set Sender Gmail & App Password in Manager Dashboard.',
    };
  }
  const recipient = normalizeEmail(userRow.email);
  if (!isValidEmail(recipient)) {
    return { ok: false, message: 'No valid Gmail address is linked to this account.' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (enforceCooldown) {
    const recent = await db.get(
      `SELECT created_at FROM otp_codes WHERE user_id = ? AND expected_role = ? AND used = 0 ORDER BY id DESC LIMIT 1`,
      [userRow.id, expectedRole]
    );
    if (recent && now - Number(recent.created_at) < OTP_RESEND_COOLDOWN_SECONDS) {
      const waitS = OTP_RESEND_COOLDOWN_SECONDS - (now - Number(recent.created_at));
      return { ok: false, message: `Please wait ${waitS}s before requesting another OTP.` };
    }
  }

  await db.run('UPDATE otp_codes SET used = 1 WHERE user_id = ? AND expected_role = ? AND used = 0', [userRow.id, expectedRole]);
  const otpCode = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const otpHash = hashPassword(otpCode);
  const expiresAt = now + OTP_EXPIRY_SECONDS;
  const res = await db.run(
    `INSERT INTO otp_codes (user_id, email, expected_role, otp_hash, expires_at, attempts, used, created_at)
     VALUES (?, ?, ?, ?, ?, 0, 0, ?)`,
    [userRow.id, recipient, expectedRole, otpHash, expiresAt, now]
  );

  try {
    await sendGmailOtpEmail(sender, appPass, recipient, otpCode, userRow.full_name, expectedRole);
  } catch (err) {
    await db.run('UPDATE otp_codes SET used = 1 WHERE id = ?', [res.lastInsertRowid]);
    return { ok: false, message: `Could not send OTP email: ${err.message}` };
  }
  return { ok: true, message: `6-digit OTP sent to ${recipient}. Valid for 5 minutes.` };
}

export async function verifyUserOtp(db, userRow, expectedRole, otpCode) {
  const cleaned = String(otpCode || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleaned)) {
    return { ok: false, message: 'Please enter the 6-digit OTP code.' };
  }
  const otpRow = await db.get(
    `SELECT id, otp_hash, expires_at, attempts FROM otp_codes
     WHERE user_id = ? AND expected_role = ? AND used = 0 ORDER BY id DESC LIMIT 1`,
    [userRow.id, expectedRole]
  );
  if (!otpRow) return { ok: false, message: 'No active OTP found. Please request a new OTP.' };

  const now = Math.floor(Date.now() / 1000);
  if (now > Number(otpRow.expires_at)) {
    await db.run('UPDATE otp_codes SET used = 1 WHERE id = ?', [otpRow.id]);
    return { ok: false, message: 'This OTP has expired. Please request a new OTP.' };
  }
  const attempts = Number(otpRow.attempts || 0);
  if (attempts >= OTP_MAX_ATTEMPTS) {
    await db.run('UPDATE otp_codes SET used = 1 WHERE id = ?', [otpRow.id]);
    return { ok: false, message: 'Too many failed OTP attempts. Please request a new OTP.' };
  }
  if (!verifyPassword(otpRow.otp_hash, cleaned)) {
    const next = attempts + 1;
    await db.run('UPDATE otp_codes SET attempts = ?, used = ? WHERE id = ?', [next, next >= OTP_MAX_ATTEMPTS ? 1 : 0, otpRow.id]);
    return {
      ok: false,
      message: next >= OTP_MAX_ATTEMPTS
        ? 'Incorrect OTP. Maximum attempts reached; request a new OTP.'
        : 'Invalid OTP code. Please check your Gmail and try again.',
    };
  }
  await db.run('UPDATE otp_codes SET used = 1 WHERE id = ?', [otpRow.id]);
  return { ok: true, message: 'Verified' };
}

export async function sendTransactionalEmail(db, {
  recipient,
  subject,
  htmlBody,
  templateType,
  idempotencyKey = '',
  suppressRealSend = false,
  attachmentBuffer = null,
  attachmentFilename = 'invoice.pdf',
}) {
  const toAddr = normalizeEmail(recipient);
  if (!isValidEmail(toAddr)) {
    return { ok: false, message: 'Recipient does not have a valid email address.' };
  }
  if (idempotencyKey) {
    const dup = await db.get("SELECT id FROM email_logs WHERE idempotency_key = ? AND status = 'sent'", [idempotencyKey]);
    if (dup) return { ok: false, message: 'This notification email was already sent (duplicate prevented).' };
  }

  if (suppressRealSend || process.env.NODE_ENV === 'test') {
    await db.run(
      `INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
       VALUES (?, ?, ?, 'queued', ?, 'Email suppressed in development/testing mode', ?)`,
      [toAddr, subject, templateType, idempotencyKey, nowIstStr()]
    );
    return { ok: true, message: `Email logged in queue for ${toAddr} (real sending suppressed in test/dev).` };
  }

  const { sender, appPass } = await getGmailSmtpConfig(db);
  if (!sender || !appPass) {
    await db.run(
      `INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
       VALUES (?, ?, ?, 'failed', ?, 'Gmail SMTP not configured', ?)`,
      [toAddr, subject, templateType, idempotencyKey, nowIstStr()]
    );
    return { ok: false, message: 'Gmail SMTP is not configured.' };
  }

  try {
    const opts = {
      to: toAddr,
      subject,
      text: `${subject}\n\nPlease view this email in an HTML-capable client.`,
      html: htmlBody,
    };
    if (attachmentBuffer) {
      opts.attachments = [{ filename: attachmentFilename, content: attachmentBuffer, contentType: 'application/pdf' }];
    }
    await sendViaGmail(sender, appPass, opts);
    await db.run(
      `INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
       VALUES (?, ?, ?, 'sent', ?, '', ?)`,
      [toAddr, subject, templateType, idempotencyKey, nowIstStr()]
    );
    return { ok: true, message: `Email sent to ${toAddr}.` };
  } catch (err) {
    await db.run(
      `INSERT INTO email_logs (recipient, subject, template_type, status, idempotency_key, error_detail, created_at)
       VALUES (?, ?, ?, 'failed', ?, ?, ?)`,
      [toAddr, subject, templateType, idempotencyKey, String(err.message || err).slice(0, 300), nowIstStr()]
    );
    return { ok: false, message: `Email delivery failed: ${err.message}` };
  }
}

export function sendPaymentConfirmationEmail(db, { recipient, customerName, amount, receiptNo, paymentDate, suppressRealSend }) {
  const subject = `Payment Verified (${fmtInr(amount)}) — Receipt ${receiptNo}`;
  const htmlBody = buildEmailHtml(
    'Payment Confirmation',
    'Payment Verified',
    `<p style="margin:0 0 12px;">Hello <strong>${customerName}</strong>,</p>
     <p style="margin:0 0 12px;">Your payment of <strong>${fmtInr(amount)}</strong> on ${formatDisplayDate(paymentDate)} has been verified.</p>
     <p style="margin:0;">Receipt Number: <strong>${receiptNo}</strong></p>`
  );
  return sendTransactionalEmail(db, {
    recipient,
    subject,
    htmlBody,
    templateType: 'payment_confirmation',
    idempotencyKey: `pay-${receiptNo}`,
    suppressRealSend,
  });
}

export function sendDueReminderEmail(db, { recipient, customerName, dueAmount, upiLink = '', suppressRealSend }) {
  const subject = `Sonamonir Rannaghor — Outstanding Due Reminder (${fmtInr(dueAmount)})`;
  const upiHtml = upiLink
    ? `<p style="margin:14px 0 0;"><a href="${upiLink}" style="background:#012D1D;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700;">Pay ${fmtInr(dueAmount)} via UPI</a></p>`
    : '';
  const htmlBody = buildEmailHtml(
    'Payment Reminder',
    'Due Reminder',
    `<p style="margin:0 0 12px;">Hello <strong>${customerName}</strong>,</p>
     <p style="margin:0 0 12px;">This is a gentle reminder that your current outstanding meal balance is <strong style="color:#A13F23;">${fmtInr(dueAmount)}</strong>.</p>
     ${upiHtml}`
  );
  return sendTransactionalEmail(db, {
    recipient,
    subject,
    htmlBody,
    templateType: 'due_reminder',
    suppressRealSend,
  });
}

export function sendOrderStatusEmail(db, { recipient, customerName, orderId, itemName, status, suppressRealSend }) {
  const cap = String(status || '').charAt(0).toUpperCase() + String(status || '').slice(1);
  const subject = `Order #${orderId} Update: ${cap}`;
  const htmlBody = buildEmailHtml(
    `Order #${orderId} — ${cap}`,
    'Order Update',
    `<p style="margin:0 0 12px;">Hello <strong>${customerName}</strong>,</p>
     <p style="margin:0;">Your order <strong>#${orderId} (${itemName})</strong> status is now: <strong>${cap}</strong>.</p>`
  );
  return sendTransactionalEmail(db, {
    recipient,
    subject,
    htmlBody,
    templateType: 'order_status',
    idempotencyKey: `order-${orderId}-${status}`,
    suppressRealSend,
  });
}
