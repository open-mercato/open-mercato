import React from 'react'
import { Html, Head, Preview, Body, Container, Heading, Text, Section, Button, Hr } from '@react-email/components'

export type QuoteSentEmailCopy = {
  preview: string
  heading: string
  total: string
  validUntil: string
  cta: string
  footer: string
  notice?: string
  signInHint?: string
}

export type QuoteSentEmailProps = {
  /** Bearer acceptance link. Omit it for a copy whose recipient must not be able to accept the quote. */
  url?: string | null
  copy: QuoteSentEmailCopy
}

export function QuoteSentEmail({ url, copy }: QuoteSentEmailProps) {
  return (
    <Html>
      <Head>
        <title>{copy.heading}</title>
      </Head>
      <Preview>{copy.preview}</Preview>
      <Body style={{ backgroundColor: '#f1f5f9', fontFamily: 'Helvetica, Arial, sans-serif', padding: '24px 0' }}>
        <Container
          style={{
            backgroundColor: '#ffffff',
            padding: '32px',
            borderRadius: '12px',
            margin: '0 auto',
            maxWidth: '520px',
          }}
        >
          <Heading style={{ fontSize: '24px', fontWeight: 600, margin: '0 0 16px' }}>{copy.heading}</Heading>
          <Text style={{ fontSize: '16px', color: '#334155', marginBottom: '12px' }}>{copy.total}</Text>
          <Text style={{ fontSize: '16px', color: '#334155', marginBottom: '16px' }}>{copy.validUntil}</Text>
          {copy.notice ? (
            <Text style={{ fontSize: '14px', color: '#334155', marginBottom: '16px' }}>{copy.notice}</Text>
          ) : null}
          {url ? (
            <Section style={{ textAlign: 'center', margin: '28px 0' }}>
              <Button
                href={url}
                style={{
                  backgroundColor: '#111827',
                  color: '#ffffff',
                  padding: '12px 24px',
                  borderRadius: '8px',
                  fontSize: '15px',
                  textDecoration: 'none',
                  display: 'inline-block',
                }}
              >
                {copy.cta}
              </Button>
            </Section>
          ) : null}
          {url && copy.signInHint ? (
            <Text style={{ fontSize: '14px', color: '#334155', margin: '0 0 16px', textAlign: 'center' }}>{copy.signInHint}</Text>
          ) : null}
          <Hr style={{ borderColor: '#e2e8f0', margin: '24px 0' }} />
          <Text style={{ fontSize: '12px', color: '#94a3b8' }}>{copy.footer}</Text>
        </Container>
      </Body>
    </Html>
  )
}
