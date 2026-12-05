// Every API address that does not exist, for every method: 404 with one fixed JSON answer (REQ-PROD-79: the team's
// routes give exactly this answer to anyone not on the team, so nothing tells them apart from an address that does not
// exist). The routes that exist are matched before this one.
import { apiNotFound } from '@/server/team/access';

export const dynamic = 'force-dynamic';

const answer = async (): Promise<Response> => apiNotFound();
export const GET = answer;
export const POST = answer;
export const PUT = answer;
export const PATCH = answer;
export const DELETE = answer;
export const OPTIONS = answer;
