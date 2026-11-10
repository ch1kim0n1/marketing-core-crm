import { SegmentsScreen } from '../../components/SegmentsScreen.tsx';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

export default function SegmentsPage() {
  return (
    <main id="main" className="bc-page bc-stack bc-step-enter">
      <div className="bc-row" style={{ justifyContent: 'space-between' }}>
        <h1>
          <Text size="xl" weight="semibold">
            Segments
          </Text>
        </h1>
      </div>
      <SegmentsScreen />
    </main>
  );
}
