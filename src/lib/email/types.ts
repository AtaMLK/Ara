export type EmailAttachment={fileName:string;mimeType:string}&({storagePath:string}|{content:Buffer});
export type SendEmailInput={from:string;to:string[];subject:string;html:string;text?:string;attachments?:EmailAttachment[];idempotencyKey:string;inquiryId?:string};
export type SendEmailResult={providerMessageId:string;threadId?:string;sentAt:string};
export interface EmailProvider{send(input:SendEmailInput):Promise<SendEmailResult>;}
