import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { one, query } from '../db/pool.js';
import { env } from '../config/env.js';
import { AppError, notFound } from '../common/errors.js';
import { localFilePath, signedDownloadUrl } from './storage.js';
import { ROLES } from '../config/constants.js';
import { getDetailedBookingHeader, detailedBookingPath } from './agent-booking-view.js';
import { rentalDocumentCategory, text, money } from './agent-booking-policy.js';
import { makeAgentPdf } from './agent-pdf.js';

const invoiceTypes=()=>[...new Set((env.AGENT_CUSTOMER_INVOICE_TYPES??'').split(',').map(x=>x.trim()).filter(Boolean))];
const allowedMime=new Set(['application/pdf','image/jpeg','image/png','image/webp']);
const documentKind=(category,service)=>{
  const c=String(category??'').toUpperCase();
  if(['BOOKING_CONFIRMATION','CONFIRMATION','ITINERARY'].includes(c))return c;
  if(service==='CAR_RENTAL'&&rentalDocumentCategory(c))return c;
  return null;
};
// Never list raw native file paths, unclassified uploads, expense receipts or internal documents.
const documentRows=async (id,ownerUserId,agentUserId,agencyId)=>query(`SELECT DISTINCT COALESCE(f.mobile_document_id,f.id) AS id,f.mobile_category AS category,COALESCE(f.mobile_original_name,f.file_org_name) AS name,f.mobile_expires_at AS expiresAt,m.disk AS disk,m.path AS storageKey,m.mime_type AS mimeType,m.size AS size,f.created_at AS createdAt FROM reservation_files rf JOIN file_managers f ON f.id=rf.mobile_file_manager_id JOIN media_files m ON m.id=f.mobile_media_file_id WHERE rf.reservation_id=? AND rf.status=1 AND f.deleted_at IS NULL AND f.mobile_visibility='PRIVATE' AND (f.mobile_expires_at IS NULL OR f.mobile_expires_at>NOW()) AND (f.created_by=? OR f.created_by=? OR EXISTS (SELECT 1 FROM users uploader WHERE uploader.id=f.created_by AND uploader.role IN (1,2)) OR EXISTS (SELECT 1 FROM agents uploaderAgent WHERE uploaderAgent.user_id=f.created_by AND uploaderAgent.agency_id=? AND uploaderAgent.deleted_at IS NULL)) ORDER BY id`,[id,ownerUserId??0,agentUserId,agencyId]);
const clientDocumentRows=async(id,userId)=>query(`SELECT DISTINCT COALESCE(f.mobile_document_id,f.id) AS id,f.mobile_category AS category,COALESCE(f.mobile_original_name,f.file_org_name) AS name,f.mobile_expires_at AS expiresAt,m.disk AS disk,m.path AS storageKey,m.mime_type AS mimeType,m.size AS size,f.created_at AS createdAt FROM reservation_files rf JOIN file_managers f ON f.id=rf.mobile_file_manager_id JOIN media_files m ON m.id=f.mobile_media_file_id WHERE rf.reservation_id=? AND rf.status=1 AND f.deleted_at IS NULL AND f.mobile_visibility='PRIVATE' AND (f.mobile_expires_at IS NULL OR f.mobile_expires_at>NOW()) AND (f.created_by=? OR EXISTS (SELECT 1 FROM users uploader WHERE uploader.id=f.created_by AND uploader.role IN (1,2))) ORDER BY id`,[id,userId]);
async function authorizedDocumentRows(auth,id,header){
  if(auth.role===ROLES.CLIENT)return clientDocumentRows(id,auth.userId);
  const customer=await one('SELECT user_id AS userId FROM customers WHERE id=? AND deleted_at IS NULL',[header.customerId]);
  return documentRows(id,customer?.userId,auth.userId,auth.agencyId);
}
export async function agentDocumentList(auth,id){
  const header=await getDetailedBookingHeader(auth,id);
  const rows=await authorizedDocumentRows(auth,id,header);
  const items=rows.filter(r=>documentKind(r.category,header.serviceCode)&&allowedMime.has(r.mimeType)).map(r=>({id:r.id,category:r.category,name:text(r.name,191),mimeType:r.mimeType,size:r.size,expiresAt:r.expiresAt,createdAt:r.createdAt,driverIndex:rentalDocumentCategory(r.category)?Number(String(r.category).split(':')[1]??1):null,downloadPath:`${detailedBookingPath(auth,id)}/documents/${r.id}/download`}));
  const types=invoiceTypes();
  const originalFor=invoiceId=>rows.some(d=>String(d.category).toUpperCase()===`INVOICE:${invoiceId}`&&d.mimeType==='application/pdf');
  const invoices=types.length?await query(`SELECT i.id,i.invoice_id AS invoiceNumber,i.payment_status AS paymentStatus,i.created_at AS issuedAt,i.invoice_type AS invoiceType,COUNT(d.id) AS lineCount,SUM(d.price) AS subtotal,SUM(d.tax_amount) AS tax,SUM(d.total_price) AS total FROM reservation_invoices i LEFT JOIN reservation_invoice_details d ON d.reservation_invoice_id=i.id WHERE i.reservation_id=? AND CAST(i.invoice_type AS CHAR) IN (${types.map(()=>'?').join(',')}) GROUP BY i.id,i.invoice_id,i.payment_status,i.created_at,i.invoice_type ORDER BY i.id DESC`,[id,...types]):[];
  return {items,invoices:invoices.map(i=>({...i,currency:header.currency,downloadAvailable:!!i.invoiceNumber&&(originalFor(i.id)||Number(i.lineCount)>0),downloadMode:originalFor(i.id)?'ORIGINAL_PRIVATE_PDF':'RECORDED_COPY',downloadPath:`${detailedBookingPath(auth,id)}/invoices/${i.id}/download`})),invoiceAccessConfigured:types.length>0,confirmationPath:`${detailedBookingPath(auth,id)}/confirmation`,rentalDriverDocuments:{source:'BOOKING_LINKED_PRIVATE_DOCUMENTS',unmappedLegacyFilesAreNotExposed:true}};
}
export async function downloadAgentDocument(auth,id,documentId,response){
  const header=await getDetailedBookingHeader(auth,id);
  const rows=await authorizedDocumentRows(auth,id,header);
  const matches=rows.filter(r=>Number(r.id)===documentId&&documentKind(r.category,header.serviceCode)&&allowedMime.has(r.mimeType));
  if(matches.length!==1)throw notFound('Booking document not found');
  return streamPrivateDocument(matches[0],response,`booking-${id}-document-${documentId}`);
}
async function streamPrivateDocument(d,response,baseName){
  response.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'});
  const filename=`${baseName}.${{'application/pdf':'pdf','image/jpeg':'jpg','image/png':'png','image/webp':'webp'}[d.mimeType]}`;
  if(['spaces','s3'].includes(d.disk))return response.redirect(await signedDownloadUrl(d.storageKey,60));
  if(d.disk!=='local')throw new AppError(503,'DOCUMENT_STORAGE_UNAVAILABLE','This legacy document storage is not configured');
  const file=localFilePath(d.storageKey);
  const info=await stat(file).catch(()=>null);if(!info?.isFile())throw notFound('Stored document file not found');
  response.set({'Content-Type':d.mimeType,'Content-Disposition':`attachment; filename="${filename}"`,'Content-Length':String(info.size)});
  await pipeline(createReadStream(file),response);
}
const moneyLabel=(v,c)=>v==null?'Not recorded':`${c??''} ${money(v).toFixed(2)}`;
const timeLabel=loc=>[loc?.date,loc?.time,loc?.timezone].filter(Boolean).join(' ')||'Not recorded';
export function confirmationPdf(view){
  if(!view.actions.canDownloadConfirmation)throw new AppError(409,'CONFIRMATION_NOT_AVAILABLE','A confirmation requires a paid, non-cancelled booking');
  const lines=[`Booking reference: ${view.reservationNo??view.id}`,`Service: ${view.isMixedService?view.serviceCodes.join(" + "):view.serviceCode}`,`Status: ${view.status}`,`Agency: ${view.agency?.name??'Drive Luxury'}`,`Customer: ${view.customer?.fullName??'Not recorded'}`,`Passenger: ${view.passenger?.fullName??'Not recorded'}`];
  for(const j of view.journeys){lines.push('',`Journey ${j.sequenceNo} - ${j.status}`,...(view.isMixedService?[`Service: ${j.serviceCode}`]:[]),`Pickup: ${j.pickup?.address??'Not recorded'}`,`Pickup schedule: ${timeLabel(j.pickup)}`,`Drop-off: ${j.dropoff?.address??'Not recorded'}`,`Drop-off schedule: ${timeLabel(j.dropoff)}`,`Vehicle: ${j.vehicle?.model??j.vehicle?.category??'Not recorded'}`,`Passengers: ${j.passenger.passengerCount??'Not recorded'} | Luggage: ${j.passenger.luggageCount??'Not recorded'}`);for(const s of j.stops)lines.push(`Stop: ${s.address}`);for(const o of j.options)lines.push(`Option: ${o.title??'Option'} x ${o.quantity??1}`);if(j.flight?.flightNumber)lines.push(`Flight: ${j.flight.flightNumber}`);if(j.notes)lines.push(`Journey notes: ${j.notes}`);}
  lines.push('',`Subtotal: ${moneyLabel(view.payment.subtotal,view.currency)}`,`Tax: ${moneyLabel(view.payment.tax,view.currency)}`,`Total: ${moneyLabel(view.payment.total,view.currency)}`,`Paid: ${moneyLabel(view.payment.paidAmount,view.currency)}`,'This is a booking confirmation, not a tax invoice.');
  return makeAgentPdf('Booking confirmation',lines);
}
export async function downloadAgentInvoice(auth,id,invoiceId,response){
  const header=await getDetailedBookingHeader(auth,id),types=invoiceTypes();
  if(!types.length)throw new AppError(503,'CUSTOMER_INVOICE_TYPES_NOT_CONFIGURED','Customer invoice types have not been configured');
  const invoice=await one(`SELECT id,invoice_id AS invoiceNumber,created_at AS issuedAt FROM reservation_invoices WHERE id=? AND reservation_id=? AND CAST(invoice_type AS CHAR) IN (${types.map(()=>'?').join(',')})`,[invoiceId,id,...types]);
  if(!invoice?.invoiceNumber)throw notFound('Customer invoice not found');
  const documents=await authorizedDocumentRows(auth,id,header);
  const original=documents.filter(d=>String(d.category).toUpperCase()===`INVOICE:${invoiceId}`&&d.mimeType==='application/pdf');
  if(original.length===1)return streamPrivateDocument(original[0],response,`booking-${id}-invoice-${invoiceId}`);
  if(original.length>1)throw new AppError(409,'INVOICE_DOCUMENT_AMBIGUOUS','Multiple original invoice files need operations review');
  const rows=await query('SELECT description,vehicle_type AS vehicleType,price,tax_amount AS tax,total_price AS total FROM reservation_invoice_details WHERE reservation_invoice_id=? ORDER BY id',[invoiceId]);
  if(!rows.length||rows.some(x=>x.price==null||x.total==null||x.tax==null))throw new AppError(409,'INVOICE_DETAILS_INCOMPLETE','The recorded invoice lines are incomplete');
  const lines=[`Recorded invoice number: ${invoice.invoiceNumber}`,`Recorded issue date: ${invoice.issuedAt&&Number.isFinite(new Date(invoice.issuedAt).getTime())?new Date(invoice.issuedAt).toISOString().slice(0,10):'Not recorded'}`,`Booking reference: ${header.reservationNo}`,`Customer: ${header.customerName}`,`Agency: ${header.agencyName}`,'Reproduction of recorded invoice lines; not a newly issued tax invoice.',''];
  for(const row of rows)lines.push(text(row.description,1000)??'Service',`Net ${moneyLabel(row.price,header.currency)} | Tax ${moneyLabel(row.tax,header.currency)} | Total ${moneyLabel(row.total,header.currency)}`,'');
  const sum=k=>rows.reduce((s,r)=>s+Number(r[k]),0);
  lines.push(`Subtotal: ${moneyLabel(sum('price'),header.currency)}`,`Tax: ${moneyLabel(sum('tax'),header.currency)}`,`Recorded total: ${moneyLabel(sum('total'),header.currency)}`,'Currency and customer name are taken from the current reservation. Obtain the original legal invoice from operations if needed.');
  return response.set({'Content-Type':'application/pdf','Content-Disposition':`attachment; filename="booking-${id}-invoice-${invoiceId}-copy.pdf"`}).send(makeAgentPdf('Recorded invoice copy',lines));
}
