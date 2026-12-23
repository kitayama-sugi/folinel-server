import nodemailer from 'nodemailer';
import { markEmailDeliveryFailure } from './delivery-context';

function createSmtpTransport() {
  const smtpHost = process.env.SMTP_HOST;
  const smtpPort = Number(process.env.SMTP_PORT ?? 587);
  const smtpSecure = process.env.SMTP_SECURE === 'true';
  const smtpUser = process.env.SMTP_USER;
  const smtpPassword = process.env.SMTP_PASSWORD;

  if (
    !smtpHost ||
    !Number.isInteger(smtpPort) ||
    smtpPort < 1 ||
    smtpPort > 65535
  ) {
    throw new Error('SMTP 配置无效。');
  }

  if (!smtpUser || !smtpPassword) {
    throw new Error('SMTP 配置无效。');
  }

  return nodemailer.createTransport({
    host: smtpHost,
    port: smtpPort,
    secure: smtpSecure,
    requireTLS: !smtpSecure,
    auth: { user: smtpUser, pass: smtpPassword },
    tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
    logger: false,
    debug: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
}

let smtpTransport: ReturnType<typeof nodemailer.createTransport> | undefined;

async function sendCodeEmail(
  email: string,
  otp: string,
  purpose: 'registration' | 'email-change' | 'password-reset',
): Promise<void> {
  const smtpFrom = process.env.SMTP_FROM;
  if (smtpFrom !== 'noreply@whispera.ink') {
    throw new Error('SMTP 配置无效。');
  }
  const label = {
    registration: '注册',
    'email-change': '更换邮箱',
    'password-reset': '找回密码',
  }[purpose];
  smtpTransport ??= createSmtpTransport();
  await smtpTransport.sendMail({
    from: smtpFrom,
    to: email,
    subject: `Folinel ${label}验证码`,
    text: `你的${label}验证码是 ${otp}，10 分钟内有效。若这不是你的操作，请忽略此邮件。`,
    html: `<p>你的${label}验证码是：</p><p style="font-size:24px;font-weight:bold;letter-spacing:4px">${otp}</p><p>验证码 10 分钟内有效。若这不是你的操作，请忽略此邮件。</p>`,
  });
}

export async function sendRegistrationCode(
  email: string,
  otp: string,
): Promise<void> {
  try {
    await sendCodeEmail(email, otp, 'registration');
  } catch {
    // Better Auth 会接管并记录后台邮件异常；改为记请求内状态，供项目路由返回 503。
    markEmailDeliveryFailure();
  }
}

export async function sendEmailChangeCode(
  email: string,
  otp: string,
): Promise<void> {
  try {
    await sendCodeEmail(email, otp, 'email-change');
  } catch {
    // 不把 SMTP 凭据、收件地址或底层异常交给库日志／HTTP 响应。
    throw new Error('更换邮箱验证码邮件发送失败。');
  }
}

export async function sendPasswordResetCode(
  email: string,
  otp: string,
): Promise<void> {
  try {
    await sendCodeEmail(email, otp, 'password-reset');
  } catch {
    throw new Error('找回密码验证码邮件发送失败。');
  }
}

export function isSmtpConfigured(): boolean {
  const smtpHost = process.env.SMTP_HOST;
  const smtpPort = Number(process.env.SMTP_PORT ?? 587);
  const smtpUser = process.env.SMTP_USER;
  const smtpPassword = process.env.SMTP_PASSWORD;
  const smtpFrom = process.env.SMTP_FROM;
  return Boolean(
    smtpHost &&
      Number.isInteger(smtpPort) &&
      smtpPort >= 1 &&
      smtpPort <= 65535 &&
      smtpUser &&
      smtpPassword &&
      smtpFrom,
  );
}

export async function sendAlertEmail(
  recipients: string[],
  subject: string,
  text: string,
  html: string,
): Promise<void> {
  const smtpFrom = process.env.SMTP_FROM;
  if (!smtpFrom || recipients.length === 0) {
    throw new Error('SMTP 配置无效。');
  }
  smtpTransport ??= createSmtpTransport();
  await smtpTransport.sendMail({
    from: smtpFrom,
    to: recipients.join(', '),
    subject,
    text,
    html,
  });
}
