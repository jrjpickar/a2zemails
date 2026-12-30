// Campaign files are stored privately with the campaign and sent as MIME attachments.
export const MAX_ATTACHMENT_BYTES=3*1024*1024;
export const MAX_ATTACHMENT_COUNT=5;
const types={pdf:'application/pdf',doc:'application/msword',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
 xls:'application/vnd.ms-excel',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
 ppt:'application/vnd.ms-powerpoint',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
 txt:'text/plain',csv:'text/csv',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',zip:'application/zip'};
export function parseCampaignAttachment({filename,content}={}) {
 if (typeof filename!=='string'||!filename.trim()||filename.length>120||/[\\/\u0000-\u001f\u007f]/.test(filename))
  throw new TypeError('Use a file name of up to 120 characters without path separators.');
 const name=filename.trim(),type=types[name.split('.').pop().toLowerCase()];
 if (!name.includes('.')||!Object.hasOwn(types,name.split('.').pop().toLowerCase())) throw new TypeError('Use a PDF, Office, text, CSV, image or ZIP file.');
 if (typeof content!=='string'||content.length>Math.ceil(MAX_ATTACHMENT_BYTES/3)*4||!content.length||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content))
  throw new TypeError('The attachment must be a nonempty file of up to 3 MB.');
 const bytes=Buffer.from(content,'base64');
 if (!bytes.length||bytes.length>MAX_ATTACHMENT_BYTES||bytes.toString('base64')!==content) throw new TypeError('Invalid attachment data.');
 return {filename:name,contentType:type,content:bytes};
}
export async function attachmentList(query,id) {
 return (await query('SELECT id,filename,content_type AS "contentType",size FROM a2z_private.campaign_attachments WHERE campaign_id=$1 ORDER BY created_at,id',[id])).rows;
}
export async function attachmentFiles(query,id) {
 return (await query('SELECT filename,content_type AS "contentType",content FROM a2z_private.campaign_attachments WHERE campaign_id=$1 ORDER BY created_at,id',[id])).rows.map(file=>({...file,content:Buffer.from(file.content)}));
}
