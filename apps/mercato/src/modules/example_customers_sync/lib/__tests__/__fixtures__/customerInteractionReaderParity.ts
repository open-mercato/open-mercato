import type { CustomerInteractionReader as OwnerReader } from '@open-mercato/core/modules/customers/services/customerInteractionReader'
import type { CustomerInteractionReader } from '../../customerInteractions'

type AssignableTo<Source, Target> = [Source] extends [Target] ? true : false
type IsAny<Value> = 0 extends 1 & Value ? true : false
type Method = (...args: never[]) => unknown
type Item<Value> = Value extends readonly (infer Entry)[] ? Entry : Value
type Row<Call extends Method> = NonNullable<Item<NonNullable<Awaited<ReturnType<Call>>>>>
type FieldsAreTyped<Owner, Local> = IsAny<Owner> extends true
  ? false
  : [{ [Key in keyof Local]: Key extends keyof Owner ? IsAny<Owner[Key]> : true }[keyof Local]] extends [false]
    ? true
    : false
type MethodIsTyped<Name extends keyof CustomerInteractionReader> = FieldsAreTyped<
  Row<OwnerReader[Name]>,
  Row<CustomerInteractionReader[Name]>
>

export const customerInteractionReaderParity: {
  ownerReaderServesLocalCalls: AssignableTo<OwnerReader, CustomerInteractionReader>
  loadInteractionSnapshot: MethodIsTyped<'loadInteractionSnapshot'>
  findInteractionStatus: MethodIsTyped<'findInteractionStatus'>
  loadInteractionSummaries: MethodIsTyped<'loadInteractionSummaries'>
  findTodoLink: MethodIsTyped<'findTodoLink'>
  listTodoLinks: MethodIsTyped<'listTodoLinks'>
} = {
  ownerReaderServesLocalCalls: true,
  loadInteractionSnapshot: true,
  findInteractionStatus: true,
  loadInteractionSummaries: true,
  findTodoLink: true,
  listTodoLinks: true,
}
