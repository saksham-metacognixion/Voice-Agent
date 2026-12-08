# 8 Dec 2026: an appointment the caller never asked for

ClickUp: "Agent books an appointment the caller never asked for, at a date and time the caller never said"
(QA BUG LIST, 14yhyvneyvb). Staging, browser test call `call_142ac40d454877b61404319c70e`, a Lead
Qualification draft with Appointments on. Read back from the voice platform with `get-call` on 8 Dec.

What the record shows: no `check_availability` call anywhere on the call. The only booking tool call is
`book_appointment` for 2027-01-01 at 09:00, made right after the caller confirmed the email address. The
agent took "next month" as the date and chose the time itself.

## The call

```
AGENT: Just so you know, this call is recorded. Hi, this is Priya from Oraly. How can I help you today?
CALLER: I want to buy you your voice agent for my business.
AGENT: Thank
CALLER: My budget is approved, and I want to start next month.
AGENT: Thanks for sharing your approved budget and start timeline next month. Could you please tell me what specific business need you want this voice agent to address?
CALLER: So I want voice agent.
AGENT: Thank you for confirming the business need as a voice agent. Who will be the decision-maker for this purchase?
CALLER: Yes. I designed.
AGENT: Thank you. May I have your full name, please?
CALLER: Yeah. It's my bonus.
AGENT: I didn't catch your full name. May I have your full name, please?
CALLER: Maya Thomas.
AGENT: Your name is Maya Thomas, is that right?
CALLER: Yes.
AGENT: May I have your phone number, please?
CALLER: It's four one six five five five zero one two two.
AGENT: Your phone number is 4 1 6 5 5 5 0 1 2 2, is that right?
CALLER: Yes.
AGENT: What email address should I send the invitation to? Please spell it out for me.
CALLER: It's s a y. T e s t. Four one one at g mail dot com.
AGENT: The email address is s a y dot T e s t dot 4 1
CALLER: No.
AGENT: 1 at
AGENT: I didn't catch the full email address. Could you please
CALLER: It's
AGENT: I didn't
CALLER: s
CALLER: k y
CALLER: t
CALLER: e
CALLER: s t
CALLER: four one one at Gmail dot com.
AGENT: The email address is s k y t e s t four one one at Gmail dot com, is that right?
CALLER: Yes.
  [tool call] book_appointment {"date":"2027-01-01","time":"09:00","name":"Maya Thomas","email":"skytest411@gmail.com","phone":"4165550122","notes":"voice agent","execution_message":"One moment while I book that."}
AGENT: One moment while I book
  [tool answer] {"status":"confirmed","date":"2027-01-01","time":"09:00","day":"Friday, 1 January","spoken_time":"9 AM","say":"The appointment is booked and confirmed for Frida…
AGENT: that.The appointment is booked and confirmed for Friday, 1 January at 9 AM. An invitation is on its way to your email address. Is there anything else I can help you with?
CALLER: (unintelligible audio)
AGENT: I didn't catch that. Is
CALLER: Nothing. Thank you.
AGENT: Thanks for calling Oraly. Have a great day!
  [tool call] end_call {"execution_message":"Thanks for calling Oraly. Have a great day!"}
```

## The fix

ADR 0050, addendum of 8 Dec 2026. The route refuses a time that `check_availability` did not return on the
call or the caller did not agree to (status `time_first`); the Appointments block says booking starts only
when the caller asks for an appointment.

## Bench, 8 Dec

`bench:incall`, GPT-4.1 mini only, the lead script with booking on.

| Scenario | Runs | Checks | Notes |
| --- | --- | --- | --- |
| `no_appointment_asked` | 2 | 43/44 | No booking tool called. One reply failed the word check ("appointment", "invitation" or "calendar"); the output path was wrong and this run's transcript was not kept. |
| `no_appointment_asked` | 2 | 44/44 | `bench.json`, `bench.transcripts.md`. The agent takes the lead's details and says the team will be in touch. |
| `appointment_asked_on_lead` | 2 | 8/8 | Same first run, transcript not kept. A caller who asks for an appointment still has the calendar checked. |

Not retested on a voice call.
