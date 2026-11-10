'use client';

import type { ReactNode } from 'react';

import {
  AppHeader,
  BrandMark,
  EmptyState,
  SectionLabel,
  Wordmark,
  appHeaderLinkClass,
} from '@bc/brand';
import { Avatar } from 'twenty-ui/src/primitives/data-display/Avatar/Avatar';
import { Breadcrumb } from 'twenty-ui/src/primitives/navigation/Breadcrumb/Breadcrumb';
import { Chip } from 'twenty-ui/src/primitives/data-display/Chip/Chip';
import { Status } from 'twenty-ui/src/primitives/data-display/Status/Status';
import { Tag } from 'twenty-ui/src/primitives/data-display/Tag/Tag';
import { Banner } from 'twenty-ui/src/primitives/feedback/Banner/Banner';
import { ProgressBar } from 'twenty-ui/src/primitives/feedback/ProgressBar/ProgressBar';
import { Skeleton } from 'twenty-ui/src/primitives/feedback/Skeleton/Skeleton';
import { Checkbox } from 'twenty-ui/src/primitives/input/Checkbox/Checkbox';
import { Input } from 'twenty-ui/src/primitives/input/Input/Input';
import { Select } from 'twenty-ui/src/primitives/input/Select/Select';
import { Switch } from 'twenty-ui/src/primitives/input/Switch/Switch';
import { Button } from 'twenty-ui/src/primitives/input/Button/Button';
import { Tabs } from 'twenty-ui/src/primitives/navigation/Tabs/Tabs';
import { Card } from 'twenty-ui/src/primitives/surfaces/Card/Card';
import { Dialog } from 'twenty-ui/src/primitives/surfaces/Dialog/Dialog';
import { Tooltip } from 'twenty-ui/src/primitives/surfaces/Tooltip/Tooltip';
import { Heading } from 'twenty-ui/src/primitives/typography/Heading/Heading';
import { Text } from 'twenty-ui/src/primitives/typography/Text/Text';

const IMPORT_TARGETS = [
  { value: 'companies', label: 'Companies' },
  { value: 'contacts', label: 'Contacts' },
  { value: 'deals', label: 'Deals' },
];

const KIT_SECTIONS = [
  { id: 'buttons', label: 'Buttons' },
  { id: 'inputs', label: 'Inputs' },
  { id: 'surfaces', label: 'Surfaces' },
  { id: 'feedback', label: 'Feedback' },
  { id: 'data', label: 'Data' },
  { id: 'brand', label: 'Brand' },
  { id: 'wizard', label: 'Wizard step' },
];

function KitSection({
  id,
  label,
  title,
  description,
  children,
}: {
  id: string;
  label: string;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section id={id} className="bc-stack bc-enter">
      <div className="bc-stack">
        <SectionLabel>{label}</SectionLabel>
        <Heading level={2} size="lg">
          {title}
        </Heading>
        {description ? (
          <Text size="sm" color="secondary">
            {description}
          </Text>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function ButtonsSection() {
  return (
    <KitSection
      id="buttons"
      label="Primitives"
      title="Buttons"
      description="Twenty-ui Button in the brand theme. Accent maps to clay."
    >
      <div className="bc-row">
        <Button variant="solid" color="accent">
          Import file
        </Button>
        <Button variant="outline" color="accent">
          Review mapping
        </Button>
        <Button variant="soft" color="accent">
          Soft accent
        </Button>
        <Button variant="ghost">Ghost</Button>
        <Button variant="link" color="accent">
          Link style
        </Button>
      </div>
      <div className="bc-row">
        <Button variant="solid" color="neutral">
          Neutral
        </Button>
        <Button variant="solid" color="danger">
          Delete
        </Button>
        <Button variant="solid" color="success">
          Success
        </Button>
        <Button variant="outline" color="neutral">
          Outline neutral
        </Button>
        <Button variant="ghost" color="danger">
          Ghost danger
        </Button>
        <Button disabled>Disabled</Button>
        <Button loading>Loading</Button>
        <Button size="sm">Small</Button>
      </div>
    </KitSection>
  );
}

function InputsSection() {
  return (
    <KitSection
      id="inputs"
      label="Primitives"
      title="Inputs"
      description="Input, Select, Checkbox and Switch. Focus rings use the brand ring."
    >
      <div className="bc-card bc-stack">
        <Input placeholder="Search contacts" aria-label="Search contacts" />
        <Select.Root items={IMPORT_TARGETS} defaultValue="companies">
          <Select.Trigger aria-label="Import target type">
            <Select.Value />
            <Select.Icon />
          </Select.Trigger>
          <Select.Portal>
            <Select.Positioner sideOffset={4}>
              <Select.Popup>
                {IMPORT_TARGETS.map((target) => (
                  <Select.Item key={target.value} value={target.value}>
                    <Select.ItemText>{target.label}</Select.ItemText>
                    <Select.ItemIndicator />
                  </Select.Item>
                ))}
              </Select.Popup>
            </Select.Positioner>
          </Select.Portal>
        </Select.Root>
        <div className="bc-row">
          <Checkbox defaultChecked aria-label="Email notifications" />
          <Text size="sm">Email notifications</Text>
          <Switch defaultChecked aria-label="Weekly digest" />
          <Text size="sm">Weekly digest</Text>
        </div>
      </div>
    </KitSection>
  );
}

function SurfacesSection() {
  return (
    <KitSection
      id="surfaces"
      label="Primitives"
      title="Surfaces"
      description="Card, Tabs, Tooltip, Dialog and Breadcrumb."
    >
      <div className="bc-grid">
        <Card.Root className="bc-lift">
          <Card.Header>
            <Heading level={3} size="md">
              Import summary
            </Heading>
          </Card.Header>
          <Card.Content>
            <Text size="sm" color="secondary">
              1,204 rows read from contacts.csv. 3 columns need review before
              import.
            </Text>
          </Card.Content>
          <Card.Footer>
            <Button size="sm" variant="outline">
              Review columns
            </Button>
          </Card.Footer>
        </Card.Root>
        <Card.Root className="bc-lift">
          <Card.Content className="bc-stack">
            <Breadcrumb
              links={[
                { children: 'Workspace', href: '/workspace' },
                { children: 'Imports', href: '/imports' },
                { children: 'contacts.csv' },
              ]}
            />
            <Text size="sm" color="secondary">
              Breadcrumb inside a card. The last item is the current page.
            </Text>
          </Card.Content>
        </Card.Root>
      </div>
      <Tabs.Root defaultValue="details">
        <Tabs.List>
          <Tabs.Tab value="details">Details</Tabs.Tab>
          <Tabs.Tab value="activity">Activity</Tabs.Tab>
          <Tabs.Tab value="settings">Settings</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="details" className="bc-card">
          <Text size="sm">Details panel. Tabs keep brand focus and indicator colors.</Text>
        </Tabs.Panel>
        <Tabs.Panel value="activity" className="bc-card">
          <Text size="sm">Activity panel.</Text>
        </Tabs.Panel>
        <Tabs.Panel value="settings" className="bc-card">
          <Text size="sm">Settings panel.</Text>
        </Tabs.Panel>
      </Tabs.Root>
      <div className="bc-row">
        <Tooltip content="Column mapping evidence appears here" side="top">
          <Button variant="outline" size="sm">
            Hover for tooltip
          </Button>
        </Tooltip>
        <Dialog.Root>
          <Dialog.Trigger render={<Button variant="outline" size="sm">Open dialog</Button>} />
          <Dialog.Portal>
            <Dialog.Backdrop />
            <Dialog.Viewport>
              <Dialog.Popup size="sm">
                <Dialog.Header>
                  <Dialog.Title>Approve mapping</Dialog.Title>
                  <Dialog.Description>
                    Review the proposed field mapping before the import runs.
                  </Dialog.Description>
                </Dialog.Header>
                <Dialog.Body>
                  <Text size="sm" color="secondary">
                    12 of 14 columns mapped. 2 columns are marked for review.
                  </Text>
                </Dialog.Body>
                <Dialog.Footer>
                  <Dialog.Close render={<Button variant="outline" size="sm">Cancel</Button>} />
                  <Dialog.Close render={<Button size="sm">Approve</Button>} />
                </Dialog.Footer>
              </Dialog.Popup>
            </Dialog.Viewport>
          </Dialog.Portal>
        </Dialog.Root>
      </div>
    </KitSection>
  );
}

function FeedbackSection() {
  return (
    <KitSection
      id="feedback"
      label="Primitives"
      title="Feedback"
      description="Banner, ProgressBar and Skeleton. Status colors stay warm."
    >
      <Banner status="info" variant="soft">
        Profile finished. 3 warnings need review before import.
      </Banner>
      <Banner
        status="success"
        variant="soft"
        action={<Banner.Action onClick={() => {}}>Undo</Banner.Action>}
      >
        Imported 1,204 rows into companies.
      </Banner>
      <Banner status="warning" variant="soft">
        2 columns could not be mapped automatically.
      </Banner>
      <Banner status="error" variant="soft">
        Import stopped at row 87. Nothing was written for that batch.
      </Banner>
      <div className="bc-card bc-stack">
        <ProgressBar value={64} max={100} aria-label="Import progress" />
        <ProgressBar value={100} max={100} size="sm" aria-label="Completed step" />
        <div className="bc-row">
          <Skeleton width={180} height={14} />
          <Skeleton width={120} height={14} />
          <Skeleton width={90} height={14} />
        </div>
      </div>
    </KitSection>
  );
}

function DataSection() {
  return (
    <KitSection
      id="data"
      label="Primitives"
      title="Data display"
      description="Tag, Chip, Status and Avatar. Tag colors read the clay accent scale."
    >
      <div className="bc-row">
        <Tag color="blue">Lead</Tag>
        <Tag color="green">Customer</Tag>
        <Tag color="orange">At risk</Tag>
        <Tag color="red">Churned</Tag>
        <Tag color="gray">Archived</Tag>
        <Tag color="transparent">Draft</Tag>
      </div>
      <div className="bc-row">
        <Chip>Default chip</Chip>
        <Chip variant="soft" color="primary">
          Soft primary
        </Chip>
        <Chip variant="outline">Outline</Chip>
        <Chip size="md" variant="solid">
          Solid medium
        </Chip>
      </div>
      <div className="bc-row">
        <Status color="green">Active</Status>
        <Status color="blue">In review</Status>
        <Status color="orange">Waiting</Status>
        <Status color="red">Failed</Status>
        <Status color="gray" loading>
          Syncing
        </Status>
      </div>
      <div className="bc-row">
        <Avatar name="Ada Lovelace" size="sm" />
        <Avatar name="Grace Hopper" size="md" />
        <Avatar name="Alan Turing" size="lg" />
        <Avatar name="Katherine Johnson" size="xl" />
      </div>
    </KitSection>
  );
}

function BrandSection() {
  return (
    <KitSection
      id="brand"
      label="Brand pieces"
      title="Brand components"
      description="Components @bc/brand owns that Twenty does not provide."
    >
      <div className="bc-row">
        <BrandMark size={20} />
        <BrandMark size={32} />
        <BrandMark size={48} />
        <Wordmark />
      </div>
      <div
        className="bc-card bc-row"
        style={{ background: 'var(--bc-dark)', borderColor: 'var(--bc-dark-line)' }}
      >
        <BrandMark size={24} tone="dark" />
        <Wordmark tone="dark" />
      </div>
      <EmptyState
        icon={<BrandMark size={40} />}
        title="No imports yet"
        description="Upload a CSV or Excel file and Business Core will propose a mapping you can review before anything is written."
        action={<Button size="sm" color="accent">Import a file</Button>}
      />
    </KitSection>
  );
}

function WizardMockSection() {
  return (
    <KitSection
      id="wizard"
      label="Composition"
      title="Mock wizard step"
      description="A first import step assembled from the same primitives the app uses."
    >
      <Card.Root className="bc-lift">
        <Card.Content>
          <div className="bc-stack">
            <div className="bc-row">
              <Chip size="sm" variant="soft" color="primary">
                Step 1 of 4
              </Chip>
              <Status color="blue">Not started</Status>
            </div>
            <Heading level={3} size="lg">
              Add your data
            </Heading>
            <Text size="sm" color="secondary">
              Drop a CSV or Excel export here, or pick a sample file to see how
              the import flow works.
            </Text>
            <Card.Root variant="compact" borderStyle="dashed">
              <Card.Content>
                <Text size="sm" color="secondary">
                  Drop your file here, or browse
                </Text>
              </Card.Content>
            </Card.Root>
            <div className="bc-row">
              <Button variant="solid" color="accent" className="bc-press">
                Choose file
              </Button>
              <Button variant="ghost">Use sample data</Button>
              <Tooltip content="Supported: CSV, XLSX, JSON, ZIP" side="top">
                <Button variant="link" size="sm">
                  Supported formats
                </Button>
              </Tooltip>
            </div>
          </div>
        </Card.Content>
      </Card.Root>
    </KitSection>
  );
}

export function KitShowcase() {
  return (
    <>
      <AppHeader
        nav={
          <>
            {KIT_SECTIONS.map((section) => (
              <a key={section.id} className={appHeaderLinkClass} href={`#${section.id}`}>
                {section.label}
              </a>
            ))}
          </>
        }
        actions={
          <Button size="sm" variant="solid" color="accent" className="bc-press">
            Get started
          </Button>
        }
      />
      <main id="main" className="bc-page bc-stack">
        <div className="bc-stack">
          <SectionLabel>Design kit</SectionLabel>
          <Heading level={1} size="xl">
            Business Core kit
          </Heading>
          <Text size="sm" color="secondary">
            Twenty-ui primitives re-skinned through the brand theme, plus the
            brand components Twenty does not cover. Everything on this page
            runs on the same theme.css the app loads.
          </Text>
        </div>
        <ButtonsSection />
        <InputsSection />
        <SurfacesSection />
        <FeedbackSection />
        <DataSection />
        <BrandSection />
        <WizardMockSection />
      </main>
    </>
  );
}
