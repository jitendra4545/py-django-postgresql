import { query, one, transaction } from '../db/pool.js';
import { AppError, notFound } from '../common/errors.js';
import { pageResponse, pagination } from '../common/pagination.js';
import { writeActivityLog } from './activity-log.js';

const columns = `e.id,e.reservation_id AS reservationId,e.assignment_id AS assignmentId,
  e.driver_id AS driverId,r.reservation_no AS reservationNo,e.category,e.amount,e.currency,e.description,
  e.document_id AS documentId,e.status,e.review_note AS reviewNote,e.incurred_at AS incurredAt,
  e.reviewed_by_user_id AS reviewedByUserId,e.reviewed_at AS reviewedAt,e.created_at AS createdAt,e.updated_at AS updatedAt`;
const present = e => ({ ...e, statusLabel: e.status === 'SUBMITTED' ? 'pending' : e.status.toLowerCase() });

export async function listDriverExpenses(filters, driverId = null) {
  const { page, perPage, offset } = pagination(filters);
  const clauses = ['1=1'], args = [];
  for (const [value, column] of [[driverId,'e.driver_id'],[filters.reservationId,'e.reservation_id'],
    [filters.assignmentId,'e.assignment_id'],[filters.status==='PENDING'?'SUBMITTED':filters.status,'e.status']]) {
    if (value != null && value !== '') { clauses.push(`${column}=?`); args.push(value); }
  }
  const from = `FROM app_driver_expenses e JOIN reservations r ON r.id=e.reservation_id WHERE ${clauses.join(' AND ')}`;
  const [items, count] = await Promise.all([
    query(`SELECT ${columns} ${from} ORDER BY e.id DESC LIMIT ? OFFSET ?`,[...args,perPage,offset]),
    one(`SELECT COUNT(*) AS total ${from}`,args),
  ]);
  return pageResponse(items.map(present),Number(count.total),page,perPage);
}

export async function loadDriverExpense(id) {
  const expense = await one(`SELECT ${columns} FROM app_driver_expenses e
    JOIN reservations r ON r.id=e.reservation_id WHERE e.id=?`,[id]);
  if (!expense) throw notFound('Expense not found');
  return present(expense);
}

export async function reviewDriverExpense({expenseId,status,reviewNote=null,actorUserId}) {
  return transaction(async connection => {
    const [rows] = await connection.execute('SELECT * FROM app_driver_expenses WHERE id=? FOR UPDATE',[expenseId]);
    const expense = rows[0];
    if (!expense) throw notFound('Expense not found');
    const [owners] = await connection.execute('SELECT user_id FROM drivers WHERE id=?',[expense.driver_id]);
    if (expense.status === status) return { id:Number(expenseId),status,userId:owners[0]?.user_id,reused:true };
    const allowed = { SUBMITTED:['APPROVED','REJECTED'],APPROVED:['REIMBURSED'],REJECTED:[],REIMBURSED:[] };
    if (!allowed[expense.status]?.includes(status))
      throw new AppError(409,'EXPENSE_TRANSITION_INVALID',`Cannot change expense from ${expense.status} to ${status}`);
    await connection.execute(`UPDATE app_driver_expenses SET status=?,review_note=?,reviewed_by_user_id=?,
      reviewed_at=NOW(),updated_at=NOW() WHERE id=?`,[status,reviewNote,actorUserId,expenseId]);
    await writeActivityLog(connection,{subjectType:'DriverExpense',subjectId:expenseId,featureName:'expense_review',
      featureId:expenseId,action:'updated',description:reviewNote??status,
      oldValues:{status:expense.status},newValues:{status,reviewNote},userId:actorUserId});
    return { id:Number(expenseId),status,userId:owners[0]?.user_id,reused:false };
  });
}
