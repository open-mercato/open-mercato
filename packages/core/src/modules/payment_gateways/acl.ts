export const features = [
  { id: 'payment_gateways.view', title: 'View payment gateway transactions', module: 'payment_gateways' },
  { id: 'payment_gateways.manage', title: 'Create and manage payment sessions', module: 'payment_gateways', dependsOn: ['payment_gateways.view'] },
  { id: 'payment_gateways.capture', title: 'Capture authorized payments', module: 'payment_gateways', dependsOn: ['payment_gateways.view'] },
  { id: 'payment_gateways.refund', title: 'Refund captured payments', module: 'payment_gateways', dependsOn: ['payment_gateways.view'] },
]

export default features
