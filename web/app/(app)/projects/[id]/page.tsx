import { notFound } from 'next/navigation';
import { ProjectsError } from '@backend/projects';
import { requireCreator } from '@/server/session';
import { projectView } from '@/server/views';
import { ProjectPage } from '@/components/Project';
import { PROJECT_POLL_MS } from '@/server/constants';
import { UUID } from '@/server/http';

export const dynamic = 'force-dynamic';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const c = await requireCreator();
  let v;
  try {
    v = await projectView(c.creatorId, id);
  } catch (e) {
    if (e instanceof ProjectsError && (e.code === 'not_found' || e.code === 'invalid')) notFound();
    throw e;
  }
  return <ProjectPage initial={v} pollMs={PROJECT_POLL_MS} />;
}
