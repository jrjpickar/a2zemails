const emailPattern=/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
export function proposalProvenance(value) {
 if (!value || typeof value!=='object') throw new TypeError('Invalid Desk proposal.');
 const {opportunityId,gcEmail,projectName,firstName,requestedBy}=value;
 if (typeof opportunityId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(opportunityId)||/^(pending|booking)-/.test(opportunityId)||
     ![gcEmail,requestedBy].every(v=>typeof v==='string'&&v.length<=254&&emailPattern.test(v))||
     typeof projectName!=='string'||!projectName.trim()||projectName.length>500||/[\x00-\x1f\x7f]/.test(projectName)||
     typeof firstName!=='string'||firstName.length>100||/[\x00-\x1f\x7f]/.test(firstName)) {
  throw new TypeError('Invalid Desk proposal.');
 }
 return {opportunityId,gcEmail:gcEmail.toLowerCase(),projectName:projectName.trim(),firstName:firstName.trim(),requestedBy:requestedBy.toLowerCase()};
}
