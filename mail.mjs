import nodemailer from 'nodemailer';

const origin = 'https://cutroom.amarialaa.com';
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const card = (preheader, heading, intro, detail, action = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#f5f3fa;color:#211b30;font-family:Arial,Helvetica,sans-serif"><div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f3fa"><tr><td align="center" style="padding:32px 16px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border:1px solid #e4deef;border-radius:18px"><tr><td style="padding:28px 32px 18px"><span style="display:inline-block;background:#b3a4ff;color:#211844;border-radius:9px;padding:8px 11px;font-weight:bold">⌗</span> <strong style="font-size:20px;letter-spacing:-.5px">Cutroom</strong></td></tr><tr><td style="padding:0 32px 30px"><h1 style="font-size:26px;line-height:1.2;margin:8px 0 14px">${escapeHtml(heading)}</h1><p style="font-size:16px;line-height:1.55;color:#514b5d;margin:0 0 20px">${escapeHtml(intro)}</p>${detail}${action}</td></tr></table><p style="max-width:560px;font-size:12px;line-height:1.5;color:#777181;margin:18px 0 0">Sent by Cutroom at cutroom.amarialaa.com. If you weren't expecting this, you can ignore this email.</p></td></tr></table></body></html>`;

function emailContent(code, review) {
  if (!review) return {
    subject: `${code} is your Cutroom verification code`,
    text: `Your Cutroom verification code: ${code}\n\nIt expires in 10 minutes. Enter it at ${origin} to verify your email.\n\nIf you did not request it, ignore this message.`,
    html: card('Your six-digit Cutroom verification code', 'Verify your email', 'Enter this code on the Cutroom upload page. It expires in 10 minutes.', `<p style="background:#f4f0ff;border-radius:12px;padding:18px 20px;text-align:center;font-size:32px;font-weight:bold;letter-spacing:8px;margin:0">${escapeHtml(code)}</p>`),
  };
  const url = new URL(review.url);
  if (url.origin !== origin || !/^\/r\/[a-zA-Z0-9_-]+$/.test(url.pathname)) throw new Error('Invalid review URL');
  const expiry = new Date(review.expires).toUTCString();
  const intro = review.invitation
    ? 'Someone shared files with you for review. Open the link to view them and leave timecoded feedback.'
    : 'Your review link is ready. Share the link and password with the people you want to invite.';
  return {
    subject: review.invitation ? 'A Cutroom review is ready for you' : 'Your Cutroom review link is ready',
    text: `${intro}\n\nReview link: ${url.href}\n10-digit password: ${code}\nLink expires: ${expiry}\n\nThis link opens only at ${origin}. If this invitation was unexpected, ignore this email.`,
    html: card('Your private review link and password', review.invitation ? 'A review is ready for you' : 'Your review is ready', intro,
      `<p style="font-size:13px;color:#686174;margin:0 0 8px">10-digit review password</p><p style="background:#f4f0ff;border-radius:12px;padding:17px 20px;text-align:center;font-size:28px;font-weight:bold;letter-spacing:4px;margin:0 0 20px">${escapeHtml(code)}</p><p style="color:#686174;font-size:13px;margin:0 0 12px">Link expires ${escapeHtml(expiry)}.</p>`,
      `<a href="${escapeHtml(url.href)}" style="display:inline-block;background:#9d8af2;color:#211844;text-decoration:none;border-radius:10px;padding:14px 22px;font-size:16px;font-weight:bold">Open review</a><p style="font-size:13px;line-height:1.5;color:#686174;margin:18px 0 0">Only open links beginning with <strong>${origin}/r/</strong>. You can also copy this address into your browser:<br><a href="${escapeHtml(url.href)}" style="color:#5541ad;overflow-wrap:anywhere">${escapeHtml(url.href)}</a></p>`),
  };
}

export function gmailSender(password) {
  const transport = nodemailer.createTransport({
    host: 'smtp.gmail.com', port: 465, secure: true,
    auth: { user: 'contact@amarialaa.com', pass: password },
    connectionTimeout: 8_000, greetingTimeout: 8_000, socketTimeout: 12_000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  return (email, code, review) => transport.sendMail({
    from: { name: 'Cutroom', address: 'cutroom@amarialaa.com' },
    to: [{ address: email }],
    ...(review?.copy && { bcc: [{ address: review.copy }] }),
    ...emailContent(code, review),
  });
}

export function gmailApplicationSender(password) {
  const transport = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true,
    auth: { user: 'contact@amarialaa.com', pass: password }, connectionTimeout: 8_000,
    greetingTimeout: 8_000, socketTimeout: 12_000, disableFileAccess: true, disableUrlAccess: true });
  return ({ email, name, work, reason }) => transport.sendMail({
    from: { name: 'Cutroom', address: 'cutroom@amarialaa.com' },
    to: [{ address: 'contact@amarialaa.com' }],
    subject: 'Cutroom access request',
    text: `A new person requested access to Cutroom.\n\nEmail: ${email}\nFull name: ${name}\nWork: ${work}\nWhy they need it: ${reason}\n\nApprove by adding their email to CUTROOM_ALLOWED_EMAILS in Vercel Production environment variables and redeploying.`,
  });
}

export { emailContent };
