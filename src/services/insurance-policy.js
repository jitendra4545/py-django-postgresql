import { AppError } from '../common/errors.js';

// Website insurance terms belong to the selected physical vehicle. Half
// coverage is part of a rental whenever it is configured, so its legacy amount
// is descriptive data only and is never added to the customer price. The
// existing reservation_insurances record stores one combined description and
// the payable full-coverage upgrade amount.
export function resolveInsurance(source, serviceCode, requestedType) {
  if (serviceCode !== 'CAR_RENTAL') {
    if (requestedType && requestedType !== 'NONE')
      throw new AppError(422, 'INSURANCE_UNAVAILABLE', 'Insurance is not offered for this service');
    return { choices: [], defaultType: 'NONE', type: 'NONE', unitAmount: 0, included: false, text: null };
  }
  const coverage = (type, prefix, title) => {
    const amount = source[`${prefix}_insurance_amount`];
    const description = source[`${prefix}_insurance_text_en`] || source[`${prefix}_insurance_text`] ||
      source[`${prefix}_insurance_text_de`] || source[`${prefix}_insurance_text_fr`] ||
      (amount != null && Number.isFinite(Number(amount)) && Number(amount) >= 0 ? title : null);
    if (!String(description ?? '').trim()) return null;
    if (type === 'HALF')
      return {type,title,unitAmount:0,billingUnit:'DAY',included:true,description};
    if (amount == null || !Number.isFinite(Number(amount)) || Number(amount) < 0) return null;
    return {type,title,unitAmount:Number(amount),billingUnit:'DAY',included:Number(amount)===0,description};
  };
  const half=coverage('HALF','half','Half coverage');
  const full=coverage('FULL','full','Full coverage');
  const both=half&&full?{type:'BOTH',title:'Half and full coverage',unitAmount:full.unitAmount,
    billingUnit:'DAY',included:full.included,description:`${half.description}\n${full.description}`}:null;
  const none={type:'NONE',title:'No additional insurance',unitAmount:0,billingUnit:'DAY',included:false,description:null};
  const choices=[...(!half?.included?[none]:[]),...[half,full,both].filter(Boolean)];
  const defaultType=half?.included?'HALF':'NONE';
  let type=requestedType??defaultType;
  // Included half coverage remains present when a full upgrade is bought.
  if(half?.included&&type==='NONE')type='HALF';
  if(half?.included&&type==='FULL'&&full)type='BOTH';
  const selected=choices.find(choice=>choice.type===type);
  if(!selected)throw new AppError(422,'INSURANCE_UNAVAILABLE','This insurance choice is not configured for the selected vehicle class');
  const types=type==='BOTH'?['HALF','FULL']:type==='NONE'?[]:[type];
  const text=types.length?Object.fromEntries(['en','de','fr'].map(lang=>[lang,types.map(item=>{
    const prefix=item.toLowerCase();
    return source[`${prefix}_insurance_text_${lang}`]||source[`${prefix}_insurance_text_en`]||source[`${prefix}_insurance_text`]||
      (item==='HALF'?half.description:full.description);
  }).filter(Boolean).join('\n')])):null;
  return {choices,defaultType,type,unitAmount:selected.unitAmount,included:selected.included,text};
}
