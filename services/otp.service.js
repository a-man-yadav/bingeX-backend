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
  });

  return cachedTransporter;
};

const sendEmailOtp = async (to, otp, purpose) => {
  const transporter = getMailTransporter();
  if (!transporter) return false;

  const isReset = purpose === 'reset';
  const subject = isReset ? 'BingeXX — Password Reset OTP' : 'BingeXX — Verify Your Email';
  const actionText = isReset ? 'reset your password' : 'verify your account';

  await transporter.sendMail({
    from: process.env.EMAIL_FROM || process.env.SMTP_USER,
    to,
    subject,
    text: `Your BingeXX OTP to ${actionText} is ${otp}. It expires in 5 minutes.`,
    html: `
      <div style="font-family: sans-serif; line-height: 1.5;">
        <h2>${subject}</h2>
        <p>Use the OTP below to ${actionText}:</p>
        <p style="font-size: 24px; font-weight: bold; letter-spacing: 4px;">${otp}</p>
        <p>This code expires in 5 minutes. If you did not request this, you can ignore this email.</p>
      </div>
    `,
  });

  return true;
};

const sendSmsOtp = async (to, otp, purpose) => {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_PHONE_NUMBER;
  if (!sid || !authToken || !from) return false;

  const actionText = purpose === 'reset' ? 'reset your BingeXX password' : 'verify your BingeXX account';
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
      ? 'Email OTP service is not configured (install nodemailer and set SMTP_USER/SMTP_PASS)'
      : 'SMS OTP service is not configured (set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER)'
  );
};

module.exports = { sendOtpNotification };
