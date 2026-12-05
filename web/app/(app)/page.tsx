import { readProjectSetting } from '@backend/projects';
import { requireCreator } from '@/server/session';
import { projectsView } from '@/server/views';
import { NewProjectForm, ProjectsList } from '@/components/Projects';
import { BALANCE_POLL_MS } from '@/server/constants';

export const dynamic = 'force-dynamic';

export default async function ProjectsPage() {
  const c = await requireCreator();
  const v = await projectsView(c.creatorId);
  return (
    <>
      <h1>Your projects</h1>
      <NewProjectForm maxPictures={readProjectSetting('REFERENCE_MAX_COUNT')} />
      <ProjectsList initial={v.projects} pollMs={BALANCE_POLL_MS} />
    </>
  );
}
