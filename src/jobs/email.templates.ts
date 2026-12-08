const ESCAPES: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);

type InvoiceEmailData = {
    issuer: string;
    customerName: string;
    number: string;
    amount: string;
    currency: string;
    dueDate: Date | null;
    url: string;
};

export function invoiceSentEmail(d: InvoiceEmailData) {
    let money = `${d.currency} ${d.amount}`;
    try {
        money = new Intl.NumberFormat('en-US', {
            style: 'currency',
            currency: d.currency,
        }).format(Number(d.amount));
    } catch {
        // Keep a safe fallback for unsupported/invalid currency codes.
    }

    const due = d.dueDate ? d.dueDate.toDateString() : 'on receipt';

    const subject = `Invoice ${d.number} from ${d.issuer}`;

    const text =
        `Hi ${d.customerName},\n\n` +
        `${d.issuer} sent you invoice ${d.number} for ${money}. Due: ${due}.\n\n` +
        `View and pay: ${d.url}`;

    const html =
        `<p>Hi ${esc(d.customerName)},</p>` +
        `<p>${esc(d.issuer)} sent you invoice <strong>${esc(d.number)}</strong> ` +
        `for <strong>${esc(money)}</strong>. Due: ${esc(due)}.</p>` +
        `<p><a href="${esc(d.url)}">View and pay invoice</a></p>`;

    return { subject, text, html };
}