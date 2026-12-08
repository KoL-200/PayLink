import { Resend } from 'resend';
import { env } from '../../config/env';

const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

type Email = { to: string; subject: string; html: string; text: string };

export async function sendEmail(email: Email) {
    if (!resend) {
        console.log(`[email:dev] to=${email.to} subject="${email.subject}"`);
        return;
    }

    const { error } = await resend.emails.send({ from: env.EMAIL_FROM, ...email });

    // Resend returns errors instead of throwing. We must throw ourselves,
    // otherwise BullMQ thinks the job succeeded and never retries.
    if (error) throw new Error(`Resend: ${error.message}`);
}