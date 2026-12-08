import { Suspense, lazy } from 'react';
import { useStore } from './store';

const SettingsModal = lazy(() => import('./settings/SettingsModal').then((m) => ({ default: m.SettingsModal })));
const WorkflowsModal = lazy(() => import('./workflows/WorkflowsModal').then((m) => ({ default: m.WorkflowsModal })));
const WorkflowEditor = lazy(() => import('./workflows/WorkflowEditor').then((m) => ({ default: m.WorkflowEditor })));
const PresetsModal = lazy(() => import('./workflows/PresetsModal').then((m) => ({ default: m.PresetsModal })));
const ItemDetailsModal = lazy(() => import('./canvas/ItemDetailsModal').then((m) => ({ default: m.ItemDetailsModal })));
const SnapshotsModal = lazy(() => import('./projects/SnapshotsModal').then((m) => ({ default: m.SnapshotsModal })));
const OnboardingModal = lazy(() => import('./onboarding/OnboardingModal').then((m) => ({ default: m.OnboardingModal })));
const DownloadsModal = lazy(() => import('./models/DownloadsModal').then((m) => ({ default: m.DownloadsModal })));
const CommandPalette = lazy(() => import('./CommandPalette').then((m) => ({ default: m.CommandPalette })));
const ReviewModal = lazy(() => import('./review/ReviewModal').then((m) => ({ default: m.ReviewModal })));

export function Modals() {
  const modal = useStore((s) => s.modal);
  if (!modal) return null;
  let content;
  if (modal.type === 'settings') content = <SettingsModal />;
  else if (modal.type === 'workflows') content = <WorkflowsModal />;
  else if (modal.type === 'presets') content = <PresetsModal />;
  else if (modal.type === 'details') content = <ItemDetailsModal itemId={modal.itemId} />;
  else if (modal.type === 'snapshots') content = <SnapshotsModal />;
  else if (modal.type === 'onboarding') content = <OnboardingModal />;
  else if (modal.type === 'palette') content = <CommandPalette />;
  else if (modal.type === 'review') content = <ReviewModal />;
  else if (modal.type === 'downloads') content = <DownloadsModal key={modal.names.join('\n')} names={modal.names} title={modal.title} back={modal.back} />;
  else content = <WorkflowEditor key={modal.id ?? 'new'} draft={modal.draft} id={modal.id} />;
  return <Suspense fallback={null}>{content}</Suspense>;
}
