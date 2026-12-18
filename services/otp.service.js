const axios = require('axios');
const nodemailer = require('nodemailer');

let cachedTransporter = null;

const getMailTransporter = () => {
  if (cachedTransporter) return cachedTransporter;

  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!user || !pass) return null;

  const port = Number(process.env.SMTP_PORT) || 587;
  cachedTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port,
    secure: port === 465,
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });

  return cachedTransporter;
};

const sendViaBrevo = async ({ to, subject, text, html }) => {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) return false;

  const senderEmail = process.env.BREVO_SENDER_EMAIL || process.env.SMTP_USER;
  if (!senderEmail) {
    throw new Error('BREVO_SENDER_EMAIL (or SMTP_USER) is required when using Brevo');
  }

  const senderName = process.env.BREVO_SENDER_NAME || 'BingeX';
  await axios.post(
    'https://api.brevo.com/v3/smtp/email',
    {
      sender: { name: senderName, email: senderEmail },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    },
    {
      headers: {
        'api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 10000,
    }
  );

  return true;
};

const sendEmailOtp = async (to, otp, purpose) => {
  const isReset = purpose === 'reset';
  const subject = isReset ? 'BingeX — Password Reset OTP' : 'BingeX — Verify Your Email';
  const actionText = isReset ? 'reset your password' : 'verify your account';
  const text = `Your BingeX OTP to ${actionText} is ${otp}. It expires in 5 minutes.`;
  const html = `
      <div style="font-family: sans-serif; line-height: 1.5;">
        <h2>${subject}</h2>
        <p>Use the OTP below to ${actionText}:</p>
        <p style="font-size: 24px; font-weight: bold; letter-spacing: 4px;">${otp}</p>
        <p>This code expires in 5 minutes. If you did not request this, you can ignore this email.</p>
      </div>
    `;

  if (await sendViaBrevo({ to, subject, text, html })) {
    return true;
  }

  const transporter = getMailTransporter();
  if (!transporter) return false;

  await transporter.sendMail({
    from: process.env.EMAIL_FROM || process.env.SMTP_USER,
    to,
    subject,
    text,
    html,
  });

  return true;
};

const sendSmsOtp = async (to, otp, purpose) => {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_PHONE_NUMBER;
  if (!sid || !authToken || !from) return false;

  const actionText = purpose === 'reset' ? 'reset your BingeX password' : 'verify your BingeX account';
  const body = new URLSearchParams({
    To: to,
    From: from,
    Body: `Your OTP to ${actionText} is ${otp}. Valid for 5 minutes.`,
  });

  const auth = Buffer.from(`${sid}:${authToken}`).toString('base64');
  await axios.post(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, body.toString(), {
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    timeout: 10000,
  });

  return true;
};

const sendOtpNotification = async ({ type, to, otp, purpose = 'signup' }) => {
  const sent =
    type === 'email'
      ? await sendEmailOtp(to, otp, purpose)
      : await sendSmsOtp(to, otp, purpose);

  if (sent) {
    return { delivered: true, channel: type };
  }

  if (process.env.NODE_ENV !== 'production') {
    console.log(`[OTP:${purpose}] ${type}: ${to} -> ${otp}`);
    return { delivered: false, channel: 'console' };
  }

  throw new Error(
    type === 'email'
      ? 'Email OTP service is not configured (set BREVO_API_KEY or SMTP credentials)'
      : 'SMS OTP service is not configured (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER)'
  );
};

module.exports = { sendOtpNotification };
