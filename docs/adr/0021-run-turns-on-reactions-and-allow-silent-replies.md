# 0021. Run turns on reactions and allow silent replies

Status: Accepted  
Date: 2026-12-12

## Context

A quick reaction is often the most natural way to respond to a reply: asking for more detail, a shorter version, or saving something worth remembering. Beansie ignored reactions. Every turn also had to post something, even when the right answer was nothing, so an acknowledgement like "thanks" drew a filler reply or `_(empty response)_`.

## Decision

An emoji reaction from an allowed user on a beansie reply runs a turn. The reply must be an assistant record in `message_map` for the channel's current session, and the router must not be reconnecting. Anything else is ignored. The turn's content names the emoji and quotes the reply's first line. A prompt section tells the model that 🔍 expands, ✂️ shortens, and 📌 saves key facts to memory, and that any other emoji is a signal to interpret. No marker message is posted. Status reactions go on the reacted message and any answer is a Discord reply to it. Admission takes the channel lock and the turn joins the session's `pi-durable` queue, so it runs in order with message turns.

Reaction turns are best effort. They are not recorded in `discord_turns`, write no user `message_map` row, do not move the catch-up cursor, and are not recovered after a crash. Reactions made while offline are not caught up. Their answers are recorded like any other reply, so they can be forked from or reacted to.

Any turn may answer with exactly `NO_REPLY`. Beansie then posts nothing, deletes any preview it already showed, clears the progress reactions, and adds ✅ to the triggering message. The in-progress preview is held back while the text could still become `NO_REPLY`. A genuinely empty answer still posts `_(empty response)_`.

## Consequences

Reactions work as lightweight commands without new tables or columns. A reaction can be lost to a crash or an outage, and removing and re-adding one runs it again. `NO_REPLY` stays in the conversation history as the model's answer, so the model can see that it chose not to reply. A recovered message turn that ends in `NO_REPLY` completes the same way. A reaction turn already submitted to `pi-durable` when the process stops still runs on restart, but its answer only lands in the session history, not in Discord. The HTTP API returns an empty text for a `NO_REPLY` answer.
