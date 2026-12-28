import * as React from 'react'
import { Html, Head, Preview, Body, Container, Text, Section, Link } from '@react-email/components'

export type ApprovalEmailCopy = {
  preview: string
  title: string
  body: string
  cta: string
  hint?: string
}

export type ApprovalEmailProps = {
  portalUrl: string
  copy: ApprovalEmailCopy
}

const styles = {
  body: { backgroundColor: '#f9fafb', margin: 0, padding: '24px 0', fontFamily: 'Helvetica, Arial, sans-serif' } as React.CSSProperties,
  container: { backgroundColor: '#ffffff', borderRadius: 12, padding: 24, margin: '0 auto', maxWidth: 520, boxShadow: '0 1px 4px rgba(0,0,0,0.06)' } as React.CSSProperties,
  title: { fontSize: 20, fontWeight: 600, color: '#111827', margin: '0 0 12px' } as React.CSSProperties,
  paragraph: { fontSize: 14, color: '#4b5563', lineHeight: '20px', margin: '0 0 16px' } as React.CSSProperties,
  button: { display: 'inline-block', backgroundColor: '#111827', color: '#ffffff', padding: '10px 14px', borderRadius: 8, textDecoration: 'none', fontSize: 14 } as React.CSSProperties,
  hint: { fontSize: 12, color: '#6b7280', marginTop: 16 } as React.CSSProperties,
}

export function ApprovalEmail({ portalUrl, copy }: ApprovalEmailProps) {
  return (
    <Html>
      <Head />
      <Preview>{copy.preview}</Preview>
      <Body style={styles.body}>
        <Container style={styles.container}>
          <Section>
            <Text style={styles.title}>{copy.title}</Text>
            <Text style={styles.paragraph}>{copy.body}</Text>
            <Text>
              <Link href={portalUrl} style={styles.button}>{copy.cta}</Link>
            </Text>
            {copy.hint ? <Text style={styles.hint}>{copy.hint}</Text> : null}
          </Section>
        </Container>
      </Body>
    </Html>
  )
}

export default ApprovalEmail
