(async()=>{
  const status=document.getElementById('status'), journeys=document.getElementById('journeys');
  const token=window.location.hash.slice(1);
  // Remove the capability from the address bar immediately. No localStorage,
  // third-party analytics, remote images, or query-string credentials.
  window.history.replaceState(null,'',window.location.pathname);
  if(!token){status.textContent='This booking link is missing or expired.';return;}
  try{
    const response=await fetch('shared-booking/redeem',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token}),credentials:'omit',cache:'no-store'});
    if(!response.ok)throw Error();const data=await response.json();
    status.textContent=`Booking ${data.reservationNo} - ${data.isMixedService?data.serviceCodes.join(' + '):data.serviceCode} - ${data.status}`;
    for(const journey of data.journeys){const section=document.createElement('section');const heading=document.createElement('h3');heading.textContent=`Journey ${journey.sequenceNo}${data.isMixedService?' - '+journey.serviceCode:''}`;section.append(heading);
      for(const [label,location] of [['Pickup',journey.pickup],['Drop-off',journey.dropoff]]){if(!location)continue;const line=document.createElement('p');line.textContent=`${label}: ${location.address} | ${[location.date,location.time,location.timezone].filter(Boolean).join(' ')}`;section.append(line);}
      if(journey.vehicleCategory){const line=document.createElement('p');line.textContent=`Vehicle category: ${journey.vehicleCategory}`;section.append(line);}journeys.append(section);}
  }catch{status.textContent='This booking link is invalid, expired, or no longer available.';}
})();
