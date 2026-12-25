import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

const auth={role:5,customerId:9,userId:71,agencyId:null};
const header={id:42,reservationNo:'DL42',customerId:9,agencyId:null,customerName:'Demo Customer',
  customerEmail:'client@example.test',customerPhone:'+41000000000',serviceCode:'CAR_RENTAL',currency:'CHF',
  status:'CONFIRMED',legacyPaymentStatus:20,sourceChannel:'CLIENT_APP',additionalDriver:'[{"name":"Other Driver","passport":"private/key"}]'};
let calls=[],owner=true,pending=false,legacyStatus='CONFIRMED',payer=71;
const matches=(sql,params)=> {
  calls.push({sql,params});
  if(sql.includes('r.special_note AS notes')) {
    assert.match(sql,/LEFT JOIN agencies/);
    assert.match(sql,/r.customer_id=\? AND c.user_id=\?/);
    assert.deepEqual(params,[42,9,71]);
    return owner?[header]:[];
  }
  if(sql.includes('app_booking_change_requests'))return pending?[{id:1}]:[];
  if(sql.includes('app_booking_cancellation_requests'))return [];
  if(sql.includes('d.sequence_no,d.old_detail_id'))return [{id:11,sequence_no:1,status:'CONFIRMED',days:2,
    pick_up_location:'Hotel',drop_off_location:'Airport',pick_up_country_id:1,drop_off_country_id:1,
    service_details:'{"fullName":"Guest","email":"guest@example.test","passport":"secret"}',vehicle_class_id:56,passenger_count:2,luggage_count:3}];
  if(sql.includes('rv.id AS assignmentId'))return [{legId:11,id:99,vehicleClassId:56,model:'Demo Vehicle',registrationNumber:'TEST',passengerCapacity:'6',luggageCapacity:'4'}];
  if(sql.includes('rd.id AS nativeAssignmentId'))return [{legId:11,nativeAssignmentId:5,pickupDriverId:15,pickupName:'Driver',pickupPhone:'private phone'}];
  if(sql.includes('full_address AS address'))return [{legId:11,address:'Stop'},{legId:11,address:'Airport'}];
  if(sql.includes('flight_number AS flightNumber'))return [{legId:11,flightNumber:'TEST1',terminal:'A'}];
  if(sql.includes('c.reservation_details_id AS legId,c.base_rate'))return [{legId:11,total:200,totalTax:20}];
  if(sql.includes('rental_option_id AS optionId'))return [{legId:11,optionId:3,title:'Extra',quantity:1,amount:10}];
  if(sql.includes('vehicle_insurance_text_en'))return [{legId:11,title:'Full',amount:5}];
  if(sql.includes('payment_amount AS amount'))return [{id:3,amount:200}];
  if(sql.includes('SELECT id,provider,amount'))return [{id:6,provider:'datatrans',status:'PAID',amount:200,payerUserId:payer}];
  if(sql.includes('provider_reference,provider_payload')) {
    assert.match(sql,/AND user_id=\?/);assert.deepEqual(params,[42,71]);
    return [];
  }
  if(sql.includes('a.mobile_event_id AS mobileEventId'))return [
    {id:1,mobileStatus:'ARRIVED',actorUserId:123,latitude:1,longitude:2,occurredAt:'2026-01-02T10:00:00Z'},
    {id:2,action:'INTERNAL_NOTE',actorUserId:123,occurredAt:'2026-01-02T10:30:00Z'}];
  if(sql.includes('FROM reservation_files rf')){
    assert.deepEqual(params,[42,71]);assert.match(sql,/mobile_visibility='PRIVATE'/);
    assert.doesNotMatch(sql,/uploaderAgent/);
    return [{id:20,category:'RENTAL_DRIVER_PASSPORT:2',name:'driver.pdf',mimeType:'application/pdf',storageKey:'secret/path'},
      {id:21,category:'GENERAL',name:'private.pdf',mimeType:'application/pdf'},
      {id:22,category:'INVOICE:8',name:'invoice.pdf',mimeType:'application/pdf'}];
  }
  if(sql.includes('FROM reservation_invoices i LEFT JOIN')){assert.deepEqual(params,[42,'CUSTOMER']);return [{id:8,invoiceNumber:'INV8',lineCount:1}];}
  return [];
};
mock.module('../src/db/pool.js',{namedExports:{query:async(s,p)=>matches(s,p),one:async(s,p)=>matches(s,p)[0]??null}});
mock.module('../src/config/env.js',{namedExports:{env:{LEGACY_PAID_PAYMENT_STATUS:20,AGENT_CUSTOMER_INVOICE_TYPES:'CUSTOMER',GOOGLE_ROUTES_ENABLED:false}}});
mock.module('../src/services/payment-breakdown.js',{namedExports:{describePricingSection:input=>({detailId:input.detailId,totals:{total:input.lines.total}})}});
mock.module('../src/services/booking-view.js',{namedExports:{loadBookingView:async()=>({id:42,uuid:'uuid',customerId:9,agencyId:null,
  reservationNo:'DL42',status:legacyStatus,paymentStatus:20,legs:[{id:11}],costs:[],events:[],assignments:[],payments:[{id:6}],
  paymentId:6,paymentState:'PAID',paymentOption:'PAY_NOW',canRetryPayment:false})}});
mock.module('../src/services/access.js',{namedExports:{getReservationForAccess:async()=>{if(!owner)throw Object.assign(Error('Forbidden'),{status:403});}}});
mock.module('../src/services/storage.js',{namedExports:{localFilePath:()=>{throw Error('Unexpected file access');},signedDownloadUrl:()=>{throw Error('Unexpected file access');}}});
mock.module('../src/services/payment-provider.js',{namedExports:{retrievePaymentIntent:()=>{throw Error('Unexpected provider call');},toMinorUnits:()=>0,isDatatransReference:()=>false}});
const {loadCustomerBookingDetails}=await import('../src/services/client-booking-details.js');
const {loadClientBooking}=await import('../src/services/agent-booking-view.js');
const {agentDocumentList,downloadAgentDocument,confirmationPdf}=await import('../src/services/agent-booking-documents.js');
const {agentPaymentMethod}=await import('../src/services/agent-payment-method.js');

test('direct client sees rich journey and legacy fields, without private details',async()=>{
  calls=[];const b=await loadCustomerBookingDetails(auth,'42');
  assert.equal(b.agency,null);assert.equal(b.billing.agency,null);assert.equal(b.bookedBy,null);
  assert.equal(b.paymentStatus,20);assert.equal(b.paymentStatusText,'PAID');assert.equal(b.payment.status,'PAID');
  assert.equal(b.payment.total,200);assert.equal(b.payment.amountDue,0);assert.equal(b.paymentId,6);
  assert.equal(b.payment.paymentOption,'PAY_NOW');assert.equal(b.legs[0].id,11);assert.equal(b.payments[0].id,6);
  const j=b.journeys[0];assert.equal(j.passenger.fullName,'Guest');assert.equal(j.vehicle.model,'Demo Vehicle');
  assert.equal(j.chauffeur.phone,null);assert.equal(j.stops.length,1);assert.equal(j.flight.terminal,'A');
  assert.equal(j.options.length,1);assert.equal(j.insurance.length,1);assert.equal(j.rentalDays,2);
  assert.equal(j.route.previewPath,'/client/bookings/42/journeys/11/route');
  assert.equal(b.activity.length,1);assert.equal('actorUserId' in b.activity[0],false);assert.equal('location' in b.activity[0],false);
  assert.equal('payerUserId' in b.payment.transactions[0],false);assert.equal(b.payment.cardMetadataLookupAvailable,true);
  assert.equal(b.documents.items.length,1);assert.equal(b.rentalDrivers[1].documents[0].id,20);
  assert.equal(b.documents.invoices[0].downloadAvailable,true);assert.equal(b.actions.canDownloadInvoice,true);
  assert.equal(b.actions.canDownloadConfirmation,true);assert.equal(b.actions.canRebook,false);
  assert.ok(confirmationPdf(b).toString('ascii').startsWith('%PDF'));
  assert.doesNotMatch(JSON.stringify(b),/private\/key|secret\/path|private phone|\/agent\/bookings/);
});
test('non-owner denied before loading details or documents',async()=>{
  owner=false;calls=[];
  await assert.rejects(()=>loadCustomerBookingDetails(auth,42),e=>e.status===403);assert.equal(calls.length,0);
  await assert.rejects(()=>loadClientBooking(auth,42),e=>e.status===404);assert.equal(calls.length,1);
  calls=[];await assert.rejects(()=>agentDocumentList(auth,42),e=>e.status===404);assert.equal(calls.length,1);
  owner=true;
});
test('non-client and invalid ID cannot enter customer detail service',async()=>{
  calls=[];await assert.rejects(()=>loadCustomerBookingDetails({...auth,role:4},42),e=>e.status===403);
  await assert.rejects(()=>loadCustomerBookingDetails(auth,'1e3'),e=>e.status===422);assert.equal(calls.length,0);
});
test('refreshed status and existing pending request govern action flags',async()=>{
  pending=true;legacyStatus='CHANGE_PAYMENT_PENDING';
  const b=await loadCustomerBookingDetails(auth,42);
  assert.equal(b.status,'CHANGE_PAYMENT_PENDING');assert.equal(b.actions.canRequestChange,false);
  assert.equal(b.actions.canDownloadConfirmation,false);
  pending=false;legacyStatus='CONFIRMED';
});
test('agency payer cannot be used for customer masked-card lookup',async()=>{
  payer=99;const b=await loadCustomerBookingDetails(auth,42);assert.equal(b.payment.cardMetadataLookupAvailable,false);
  assert.deepEqual(await agentPaymentMethod(auth,42),{provider:null,card:null,available:false});payer=71;
});
test('unclassified document cannot be downloaded by guessing id',async()=>{
  await assert.rejects(()=>downloadAgentDocument(auth,42,21,{}),e=>e.status===404);
});
