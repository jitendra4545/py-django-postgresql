import {describe,it,expect,vi} from 'vitest';
import express from 'express';
import request from 'supertest';

const queries=vi.hoisted(()=>[]);
vi.mock('../src/common/auth.js',()=>({
  requireAuth:(req,_res,next)=>{req.auth={role:4,agencyId:9,agentId:Number(req.get('x-agent')),userId:Number(req.get('x-user'))};next();},
  requireRoles:()=>(_req,_res,next)=>next(),
}));
vi.mock('../src/db/pool.js',()=>({
  one:async(sql,params)=>{queries.push({sql,params});
    if(sql.includes('SUM(ac.due_amount)'))return {dueAmount:25,paidAmount:5};
    return {total:0};
  },
  query:async(sql,params)=>{queries.push({sql,params});return [{id:1,commissionAmount:30}];},
  transaction:async()=>{},
}));
import router from '../src/modules/agency-agent.js';

const app=express();app.use('/agent',router);
describe('individual agent commission visibility',()=>{
  it('binds agency, agent and user in the dashboard and list without changing response keys',async()=>{
    queries.length=0;
    const headers={'x-agent':'31','x-user':'1031'};
    const dashboard=await request(app).get('/agent/dashboard').set(headers);
    const listing=await request(app).get('/agent/commissions').set(headers);
    expect(dashboard.status).toBe(200);
    expect(dashboard.body.commission).toEqual({dueAmount:25,paidAmount:5});
    expect(listing.status).toBe(200);
    expect(listing.body.items[0]).toHaveProperty('commissionAmount');
    const commissionQueries=queries.filter(x=>x.sql.includes('FROM agency_commissions ac'));
    expect(commissionQueries).toHaveLength(2);
    for(const {sql,params} of commissionQueries){
      expect(params).toEqual([9,31,1031,31]);
      expect(sql).toContain('r.created_by_agent_id=?');
      expect(sql).toContain('r.created_by_agent_id IS NULL AND r.user_id=?');
      expect(sql).toContain('a.agency_id=ac.agency_id');
      expect(sql).toContain('r.status IN (1,2)');
    }
  });
});
