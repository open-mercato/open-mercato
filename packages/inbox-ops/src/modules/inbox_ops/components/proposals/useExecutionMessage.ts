import { useCallback } from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'

// Keep older stored errors and API responses readable in the reviewer's language.
export function useExecutionMessage() {
  const t = useT()
  return useCallback((message?: string | null, fallback?: string) => {
    switch (message) {
      case 'Complete the contact name before accepting':
        return t('inbox_ops.contact.name_missing_warning', 'First and last name could not be extracted. Please edit before accepting.')
      case 'Resolve errors before accepting':
        return t('inbox_ops.action.accept_blocked', 'Resolve errors before accepting')
      case 'Finalizing the committed action.':
        return t('inbox_ops.action.finalizing', 'Finishing the saved action.')
      case 'Action committed. Retry to finish reconciliation.':
        return t('inbox_ops.action.finish_link', 'The record was saved. Retry to finish updating the proposal.')
      case 'The proposal is no longer active':
      case 'Action already processed':
        return t('inbox_ops.action.stale', 'This action has changed. Return to the proposal and review it again.')
      case 'Multiple contacts use this email. Confirm the contact first.':
        return t('inbox_ops.discrepancy.desc.customer_conflict', 'Customer details conflict. Confirm the buyer before proceeding.')
      case 'Confirm the company action before creating this person.':
        return t('inbox_ops.action.company_first', 'Confirm the company action before creating this person.')
      case 'Select one shipment by ID or number and check its tracking references before accepting.':
      case 'No shipment found for the referenced order':
        return t('inbox_ops.action.verify_shipment', 'Check the order and identify one shipment by ID or number before accepting.')
      case 'Reply send is already in progress':
      case 'Reply send is already in progress or has been sent for this action':
      case 'Reply delivery is being reconciled':
        return t('inbox_ops.reply.pending', 'A send attempt already exists. Check the reply status.')
      case 'Verify the previous delivery with the email provider':
      case 'Reply delivery could not be confirmed':
        return t('inbox_ops.reply.verify', 'Delivery is uncertain. Check the email provider before sending another reply.')
      case 'Failed to send email':
        return t('inbox_ops.flash.send_reply_failed', 'Failed to send reply')
      default:
        if (message?.startsWith('Cannot resolve line item') || message === 'Sales order lines are unavailable') {
          return t('inbox_ops.action.verify_lines', 'Check that each item matches exactly one line on the order.')
        }
        return message || fallback || t('inbox_ops.flash.action_execute_failed', 'Failed to execute action')
    }
  }, [t])
}
