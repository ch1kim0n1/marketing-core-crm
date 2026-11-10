import { ImportWizard } from '../../../components/ImportWizard.tsx';

export default async function ImportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ImportWizard importId={id} />;
}
