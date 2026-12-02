# Spec: channel conversation and model controls

## Scenario: compaction reports its own outcome

Given the authorized operator sends `/compact` in the intended private chat,
when the conversation runtime completes, fails or becomes ambiguous,
then the reply states `completed`, `failed` or `uncertain` from the runtime outcome,
and no acknowledgement is treated as success.

## Scenario: uncertainty is visible and not replayed

Given a compaction returns an ambiguous result,
when the operator sends any later control,
then the ambiguous operation stays visible as pending,
and it is never replayed automatically.

## Scenario: new conversation preserves the old one

Given a conversation is active,
when the operator sends `/new`,
then a new conversation is selected and the previous one becomes archived,
and after a restart the new conversation is still active while every earlier conversation stays readable.

## Scenario: wrap-up workflow and its alias

Given the authorized operator sends `/wrapup` or `/wrap-up`,
when the wrap-up workflow completes or fails,
then the reported status is the workflow outcome,
and both spellings run the same workflow.

## Scenario: summary wraps up before compacting

Given the operator sends `/summary`,
when the wrap-up step does not complete,
then no compaction starts and the failure names the wrap-up step.
When wrap-up completes and compaction fails or is ambiguous,
then the reply is `partial` with `completed: ['wrapup']` and the compaction error.

## Scenario: model listing and selection

Given the operator sends `/model`,
when the catalog advertises models,
then the reply lists the current model and the advertised ids with a note that account availability is not verified.
Given the operator names an unsupported model,
then the selection is rejected and the current model is unchanged.
Given a supported model and an unpaused state,
then only a confirmed runtime update is persisted and reported as `selected`.

## Scenario: model change pause

Given a model-change pause applies,
when the operator sends `/model <id>`,
then the reply is `paused` and the persisted model is unchanged.

## Scenario: reasoning effort

Given the operator sends `/think`,
when the selected model advertises efforts,
then the reply lists the current effort and those efforts.
Given an effort the selected model does not advertise,
then the selection is rejected.
Given an advertised effort,
then the selection is stored and reported.

## Scenario: authorization scope

Given a slash command from another user or another chat,
then it is ignored and no runtime call is made.
Given normal text from any user in the intended chat,
then it is returned unchanged as a message.

## Scenario: overlapping operations

Given an operation is in flight,
when another control arrives,
then it is reported `busy` and is not queued,
and normal messages are still passed through.

## Scenario: finite deadlines

Given an operation exceeds its configured deadline,
when the next control arrives,
then the overdue operation settles as `uncertain` with `deadline-exceeded`,
and a late runtime completion does not claim success.

## Scenario: restart recoverability

Given the process stops while an operation is in flight,
when the controller is constructed again,
then the persisted in-flight operation surfaces as `uncertain` with `interrupted-restart`,
and it is not resumed.

## Scenario: state is private and minimal

Given controls have run,
then exactly one state file exists under the state root,
it is written through an exclusive private temporary file and a rename,
and it carries the version, the active conversation id, the confirmed model and effort,
and `inflight: null` when idle.
