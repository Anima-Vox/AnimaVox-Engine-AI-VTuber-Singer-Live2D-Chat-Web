import nodemailer from 'nodemailer';
import type { Mailer } from './mailer';

/**
 * 用一般邮箱的 SMTP 寄验证码（Gmail、QQ 邮箱、网易邮箱都可以）。
 * 内测规模（几十到一百人）用个人邮箱就够；公开上线前再换成正式的寄信平台。
 *
 * 常见设定：
 *   Gmail ：smtp.gmail.com，465，SMTP_PASS 填「应用专用密码」（要先开两步验证）
 *   QQ 邮箱：smtp.qq.com，465，SMTP_PASS 填邮箱设置里产生的「授权码」
 */
export interface SmtpMailerOptions {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  /** 寄件人，例如 AnimaVox <you@example.com> */
  from: string;
  ttlMinutes: number;
}

export function createSmtpMailer(options: SmtpMailerOptions): Mailer {
  const transport = nodemailer.createTransport({
    host: options.host,
    port: options.port,
    secure: options.secure,
    auth: { user: options.user, pass: options.pass },
  });

  return {
    async sendRegisterCode(email, code) {
      // 寄失败会丢出错误：接口回失败，验证码也不会被记下（mailer.ts 的约定）
      await transport.sendMail({
        from: options.from || options.user,
        to: email,
        subject: `AnimaVox 注册验证码：${code}`,
        text:
          `你的 AnimaVox 注册验证码是：${code}\n\n` +
          `${options.ttlMinutes} 分钟内有效。如果不是你本人操作，请忽略这封信。\n\n` +
          `—— AnimaVox 心音`,
      });
    },
  };
}
