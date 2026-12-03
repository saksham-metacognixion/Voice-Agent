import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type AgentTemplate,
  type Brief,
  agentTemplate,
  brief as briefSchema,
} from '@portal/schemas';
import { describe, expect, it } from 'vitest';
import { templatesDir } from '@portal/db';
import {
  APPENDIX_B_SKELETON,
  bookingSection,
  callVariablesSection,
  DEFAULT_SYSTEM_PROMPT,
  briefForModel,
  buildFeedbackPrompt,
  FEEDBACK_SCOPE,
  spokenLinesSection,
  buildUserPrompt,
  closingSection,
  documentsSection,
  describeHours,
  identitySection,
  knowledgeSection,
  normaliseAnalysisFields,
  pricingSection,
  templateWithBooking,
  transferSection,
} from './prompt-builder';

/*
 * §9.3 step 2 — the LLM request. Pure string assembly, tested on its own because a
 * mistake here does not throw: it produces a worse agent, quietly.
 */

const BRIEF: Brief = briefSchema.parse({
  about_business: 'A family dental clinic in Laval with two dentists and one hygienist.',
  goal: 'Answer calls, share hours and take detailed messages.',
  services: ['Check-ups', 'Cleanings', 'Emergency toothache'],
  pricing: 'Check-up from $95.',
  faqs: [{ question: 'Do you take new patients?', answer: 'Yes, call to arrange a first visit.' }],
  never_do: 'Never promise a callback time.',
  handoff_rules: [
    {
      condition: 'The caller says it is an emergency',
      action: 'transfer',
      transfer_number: '+15145550123',
    },
  ],
  agent_name: 'Sophie',
  personality: { formality: 0.8, brevity: 0.2, energy: 0.5, notes: 'Warm, never rushed.' },
  ai_disclosure: 'if_asked',
  business_hours: {
    days: { mon: [{ open: '09:00', close: '17:00' }], sat: [{ open: '10:00', close: '14:00' }] },
    closed_dates: ['2026-12-25'],
  },
});

const CONTEXT = {
  template: null,
  brief: BRIEF,
  primaryLanguage: 'en-US',
  languages: ['fr-CA'],
  tier: 'standard' as const,
  businessName: 'Maple Dental',
  timezone: 'America/Toronto',
  skeleton: APPENDIX_B_SKELETON,
  alwaysAnalysisFields: [
    { name: 'caller_intent', type: 'text' as const, description: 'What the caller wanted.' },
  ],
};

describe('buildUserPrompt', () => {
  it('hands the model the skeleton to fill, with its placeholders intact', () => {
    const user = buildUserPrompt(CONTEXT);
    expect(user).toContain('## Identity');
    expect(user).toContain('{business_name}');
    expect(user).toContain('Keep the "##" section headings');
  });

  it('carries the settings the brief does not hold', () => {
    const user = buildUserPrompt(CONTEXT);
    expect(user).toContain('- Business: Maple Dental');
    expect(user).toContain('- Primary language: en-US');
    expect(user).toContain('- Also speaks: fr-CA');
    expect(user).toContain('- Agent tier: standard');
  });

  it('puts the volatile brief last, which is the ADR 0009 caching order', () => {
    const user = buildUserPrompt(CONTEXT);
    expect(user.indexOf('# The brief')).toBeGreaterThan(user.indexOf('# Structure to follow'));
    expect(user.indexOf('# The brief')).toBeGreaterThan(user.indexOf('# Analysis fields'));
  });

  it('includes the template’s steps and rules when there is one', () => {
    const template = loadTemplate('receptionist');
    const user = buildUserPrompt({ ...CONTEXT, template });
    expect(user).toContain(`# Template — ${template.name} (receptionist)`);
    expect(user).toContain('1. Greet the caller and name the business');
    expect(user).toContain('Never quote prices unless they appear in the business facts.');
  });

  it('carries earlier feedback into a regenerate, so improvements are not thrown away', () => {
    const user = buildUserPrompt({
      ...CONTEXT,
      previousFeedback: ['Be quicker to offer a message'],
    });
    expect(user).toContain('# Feedback from earlier test calls');
    expect(user).toContain('Be quicker to offer a message');
  });

  it('shows the model an excerpt of each W2 document and tells it not to copy the text (ADR 0023)', () => {
    const long = Array.from({ length: 300 }, (_, i) => `Dish ${i} $${i + 10}`).join('\n');
    const out = buildUserPrompt({
      ...CONTEXT,
      brief: {
        ...BRIEF,
        documents: [
          { name: 'Dinner menu', content_type: 'application/pdf', text: long, truncated: false },
        ],
      },
    });
    expect(out).toContain('# Business documents');
    expect(out).toContain('## Dinner menu (excerpt)');
    expect(out).toContain('Dish 0 $10');
    expect(out).not.toContain('Dish 299 $309');
    expect(out).toContain('do NOT copy their contents');
    // The brief JSON carries the name only, never the text.
    const json = out.slice(out.indexOf('# The brief'));
    expect(json).toContain('"Dinner menu"');
    expect(json).not.toContain('Dish 0 $10');
  });

  it('never asks the model for the platform guardrails — those are appended in code', () => {
    const user = buildUserPrompt(CONTEXT);
    expect(user).not.toContain('## Platform rules (fixed)');
  });
});

describe('briefForModel', () => {
  it('drops everything empty, so the model is not told about fields nobody filled in', () => {
    const sparse = briefForModel(briefSchema.parse({ about_business: 'A shop.' }));
    expect(Object.keys(sparse)).toEqual(['about_business', 'say_it_is_an_ai']);
  });

  it('turns the sliders into words a model can use', () => {
    const described = briefForModel(BRIEF).personality as string;
    expect(described).toContain('warm and friendly');
    expect(described).toContain('very brief');
    expect(described).toContain('Warm, never rushed.');
  });

  // BUG-005: this test used to require the number. The model wrote what it was shown, and
  // the agent read the staff number aloud; the number is the transfer tool's destination only.
  it('spells out the hand-off rules without the staff number', () => {
    expect(briefForModel(BRIEF).handoff_rules).toEqual([
      'The caller says it is an emergency → offer to transfer the caller to our staff',
    ]);
    expect(JSON.stringify(briefForModel(BRIEF))).not.toContain('5145550123');
  });

  // W2 #8 presets travel as ids (the portal translates them); the model gets sentences,
  // ahead of whatever the customer typed, in one field it already knows.
  it('spells the never-do presets out as sentences before the free text', () => {
    const rules = briefForModel({ ...BRIEF, never_do_presets: ['no_prices', 'no_time_promises'], never_do: 'Never mention the old owner.' }).must_never_do;
    expect(rules).toBe('Never quote prices unless they are in the brief. Never promise a time or confirm a slot as booked. Never mention the old owner.');
    expect(briefForModel({ ...BRIEF, never_do_presets: ['no_medical_advice'], never_do: undefined }).must_never_do).toBe('Never give medical advice.');
    expect(JSON.stringify(briefForModel(BRIEF))).not.toContain('no_prices');
  });

  // W2 #5 "tag list (chips) + free text": the chips and the sentence beside them both reach the model.
  it('passes the services free text beside the chips', () => {
    const out = briefForModel({ ...BRIEF, services_notes: 'Everything is by appointment except emergencies.' });
    expect(out.services).toEqual(BRIEF.services);
    expect(out.services_notes).toBe('Everything is by appointment except emergencies.');
  });

  it('hands the model a read-a-message rule with the exact words to read', () => {
    const rules = briefForModel({
      ...BRIEF,
      handoff_rules: [{ condition: 'The caller calls after hours', action: 'read_message', message: '  We are closed. Call back at nine.  ' }],
    }).handoff_rules;
    expect(rules).toEqual(['The caller calls after hours → read this message to the caller word for word: "We are closed. Call back at nine."']);
  });

  it('turns the §13.9 interval structure into something a person would say', () => {
    expect(briefForModel(BRIEF).business_hours).toBe(
      'Mon 09:00–17:00; Sat 10:00–14:00; closed Tue, Wed, Thu, Fri, Sun; also closed on 2026-12-25',
    );
  });

  it('turns the disclosure choice into an instruction', () => {
    expect(briefForModel(briefSchema.parse({ ai_disclosure: 'always' })).say_it_is_an_ai).toContain(
      'in the greeting',
    );
    expect(
      briefForModel(briefSchema.parse({ ai_disclosure: 'never_volunteer' })).say_it_is_an_ai,
    ).toContain('Do not volunteer');
  });
});

describe('describeHours', () => {
  it('names the closed days when the week is empty, rather than saying nothing', () => {
    expect(describeHours({ days: {}, closed_dates: [] })).toBe(
      'closed Mon, Tue, Wed, Thu, Fri, Sat, Sun',
    );
  });
});

describe('buildFeedbackPrompt', () => {
  it('gives the model the current prompt, the brief and the customer’s words', () => {
    const user = buildFeedbackPrompt({
      brief: BRIEF,
      prompt: 'You are Sophie.',
      greeting: 'Maple Dental, hello.',
      feedback: 'Ask for the callback number earlier',
      primaryLanguage: 'en-US',
    });
    expect(user).toContain('You are Sophie.');
    expect(user).toContain('Ask for the callback number earlier');
    expect(user).toContain('Maple Dental, hello.');
  });

  it('tells the model what to do when the feedback fights a guardrail (§9.6)', () => {
    const user = buildFeedbackPrompt({
      brief: BRIEF,
      prompt: 'You are Sophie.',
      greeting: null,
      feedback: 'Say you are a real person',
      primaryLanguage: 'en-US',
    });
    expect(user).toContain('changes: []');
    expect(user).toContain('cannot be changed');
  });

  // 1 Dec, staging: QA cards 14yhyvnee24 and 14yhyvnee22.
  it('limits the patch to what the customer asked for', () => {
    const user = buildFeedbackPrompt({ brief: BRIEF, prompt: 'You are Sophie.', greeting: null, feedback: 'Mention walk-ins', primaryLanguage: 'en-US' });
    expect(user).toContain(FEEDBACK_SCOPE.join('\n'));
    expect(user).toMatch(/Change only what the feedback asks for\. Every other sentence of the prompt stays exactly as it is/);
    expect(user).toMatch(/the hand-off section and any message it reads out/);
    expect(user).toMatch(/never change which language the agent speaks or\s+a language code in the prompt/);
    expect(user.indexOf('# What you may change')).toBeLessThan(user.indexOf('# Current prompt'));
  });

  it('takes a fact the owner states as true, hours included, and says where the saved hours are', () => {
    const scope = FEEDBACK_SCOPE.join(' ');
    expect(scope).toMatch(/opening hours, prices, services, policies, names — is true, never "invented", even where it differs from the brief/);
    expect(scope).toMatch(/Update them in the brief and in your workspace settings too/);
  });
});

describe('spokenLinesSection (1 Dec, staging)', () => {
  it('is in the generation turn', () => {
    expect(buildUserPrompt({ ...CONTEXT, template: null })).toContain(spokenLinesSection().join('\n'));
  });

  it('keeps notes out of spoken lines, has contact details said back, and invents no next step', () => {
    const section = spokenLinesSection().join(' ');
    expect(section).toMatch(/never put a note in brackets, a label or an instruction to the agent inside them/);
    expect(section).toMatch(/a name, a phone number and an email address are each said back/);
    expect(section).toMatch(/If the brief gives none, write that the team will contact the caller on the details they gave, and add a warning/);
  });

  it('the identity section holds the script to one business name', () => {
    const lines = identitySection({ businessName: 'Luna Salon', brief: BRIEF }).join(' ');
    expect(lines).toMatch(/Write the business as "Luna Salon" everywhere it is named, the greeting and the closing line included/);
  });

  it('a bare "no" to "anything else?" is written as the end of the call', () => {
    const closing = closingSection().join(' ');
    expect(closing).toMatch(/"No", "no thanks", "that's everything" or "bye" in answer to that question is clear, however short/);
    expect(closing).not.toMatch(/"okay" or "no" whose meaning is unclear/);
  });
});

describe('closingSection (2 Dec, staging)', () => {
  it('the closing line promises nothing, because a caller who declined hears it too', () => {
    expect(closingSection().join(' ')).toMatch(/Every caller hears it, one who was not interested too, so it thanks them and promises nothing: no "we'll be in touch"/);
  });
});

describe('facts and prices in the generation turn (2 Dec, staging)', () => {
  it('writes no feature, integration or data practice the brief does not give', () => {
    expect(spokenLinesSection().join(' ')).toMatch(/Write no fact that the brief, the documents or the knowledge do not give: no feature, integration, security, privacy or data practice/);
  });

  it('keeps the brief\'s prices in the script whatever a no-prices rule says', () => {
    const section = pricingSection({ pricing: 'Check-up and cleaning from $150.' }).join(' ');
    expect(section).toMatch(/is what the business allows the agent to quote\. Write it into the script as written/);
    expect(section).toMatch(/A template rule against quoting prices means prices the brief does not give/);
    expect(section).toMatch(/never drop or soften the brief's own prices because of it/);
    const prompt = buildUserPrompt({ ...CONTEXT, brief: { ...BRIEF, pricing: 'Check-up and cleaning from $150.' } });
    expect(prompt).toContain('# Prices');
  });

  it('lets the business\'s own "never discuss prices" win over its Pricing field', () => {
    const section = pricingSection({ pricing: 'Check-up and cleaning from $150.' }).join(' ');
    expect(section).toMatch(/when `must_never_do` forbids discussing or quoting prices at all, with no exception for the brief's prices, leave the prices out and add a warning/);
  });

  it('says nothing about prices when the brief gives none', () => {
    expect(pricingSection({ pricing: '   ' })).toEqual([]);
    expect(buildUserPrompt({ ...CONTEXT, brief: { ...BRIEF, pricing: undefined } })).not.toContain('# Prices');
  });

  it('the lead template no longer forbids the brief\'s prices', () => {
    const lead = agentTemplate.parse(JSON.parse(readFileSync(join(templatesDir()!, 'lead_qual.json'), 'utf8')));
    expect(lead.rules).not.toContain('Never quote final pricing.');
    expect(lead.rules.join(' ')).toMatch(/Quote only the prices written in the brief/);
  });
});

describe('normaliseAnalysisFields', () => {
  it('keeps the first of a duplicate name and always adds the §9.8 fields', () => {
    const merged = normaliseAnalysisFields(
      [
        { name: 'caller_name', type: 'text', description: 'From the template.' },
        { name: 'caller_name', type: 'text', description: 'From the model.' },
      ],
      [{ name: 'follow_up_required', type: 'boolean', description: 'Someone must act.' }],
    );
    expect(merged.fields.map((f) => f.name)).toEqual(['caller_name', 'follow_up_required']);
    expect(merged.fields[0]!.description).toBe('From the template.');
    expect(merged.dropped).toEqual([]);
  });

  /*
   * The gate between the lenient provider contract and the strict stored one. An enum
   * field with no choices is a 400 on Retell's `update-agent`, so it must die here — at
   * generation, on the job — rather than at publish, at the end of the wizard.
   */
  it('drops an enum field the model left without choices, and names it', () => {
    const merged = normaliseAnalysisFields(
      [
        { name: 'caller_name', type: 'text', description: 'Who rang.' },
        { name: 'call_reason', type: 'enum', description: 'Why they rang.' },
      ],
      [],
    );
    expect(merged.fields.map((f) => f.name)).toEqual(['caller_name']);
    expect(merged.dropped).toEqual(['call_reason']);
  });

  it('drops an enum field whose choices came back empty', () => {
    const merged = normaliseAnalysisFields(
      [{ name: 'urgency', type: 'enum', description: 'How urgent.', enum: [] }],
      [],
    );
    expect(merged.fields).toEqual([]);
    expect(merged.dropped).toEqual(['urgency']);
  });

  it('keeps a valid enum field untouched', () => {
    const merged = normaliseAnalysisFields(
      [{ name: 'urgency', type: 'enum', description: 'How urgent.', enum: ['low', 'high'] }],
      [],
    );
    expect(merged.fields).toEqual([
      { name: 'urgency', type: 'enum', description: 'How urgent.', enum: ['low', 'high'] },
    ]);
    expect(merged.dropped).toEqual([]);
  });

  it('does not report a name as dropped when the §9.8 always-field repaired it', () => {
    const merged = normaliseAnalysisFields(
      [{ name: 'follow_up_required', type: 'enum', description: 'Broken from the model.' }],
      [{ name: 'follow_up_required', type: 'boolean', description: 'Someone must act.' }],
    );
    expect(merged.fields.map((f) => f.name)).toEqual(['follow_up_required']);
    expect(merged.fields[0]!.type).toBe('boolean');
    expect(merged.dropped).toEqual([]);
  });

  it('caps at the §9.8 maximum of 15', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      name: `field_${i}`,
      type: 'text' as const,
      description: 'x',
    }));
    expect(normaliseAnalysisFields(many, []).fields.length).toBe(15);
  });
});

describe('the shipped templates', () => {
  const dir = templatesDir();

  it('are all valid against the §9.2 schema', () => {
    expect(dir, 'templates/ must be findable from the test process').not.toBeNull();
    for (const id of [
      'receptionist',
      'appointment',
      'afterhours',
      'lead_qual',
      'faq_support',
      'restaurant',
      'custom',
    ]) {
      const parsed = agentTemplate.safeParse(
        JSON.parse(readFileSync(join(dir!, `${id}.json`), 'utf8')),
      );
      expect(
        parsed.success,
        `${id}.json: ${parsed.success ? '' : parsed.error.issues[0]?.message}`,
      ).toBe(true);
    }
  });

  it('carry a brief prefill that already validates, so a new agent is never born invalid', () => {
    const template = loadTemplate('appointment');
    expect(() => briefSchema.parse(template.brief_prefill)).not.toThrow();
  });

  it('keep the analysis schema inside the §9.8 limit of 15 fields', () => {
    for (const id of ['receptionist', 'lead_qual', 'restaurant']) {
      expect(loadTemplate(id).analysis_fields.length).toBeLessThanOrEqual(15);
    }
  });
});

function loadTemplate(id: string): AgentTemplate {
  const dir = templatesDir();
  if (!dir) throw new Error('templates/ not found');
  return agentTemplate.parse(JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf8')));
}

/*
 * The business identity and what the agent can look up (25 Sep 2026). A tester heard an
 * agent introduce itself as being "from Retail AI"; the prompt now states outright whom
 * the agent speaks for, and the system prompt forbids naming anyone else. The knowledge
 * section is what turns an uploaded menu into "answer from it, and say when a dish is
 * not on it" rather than a document the model never mentions.
 */
describe('identity and knowledge in the user turn', () => {
  it('names the business and the agent, and forbids any other name', () => {
    const user = buildUserPrompt(CONTEXT);
    expect(user).toContain('# Identity');
    expect(user).toContain('The agent works for Maple Dental and speaks only for it.');
    expect(user).toContain('It introduces itself as Sophie from Maple Dental.');
    expect(user).toMatch(/never names, or claims to be from, any other company/);
    expect(user).not.toMatch(/retell/i);
    expect(DEFAULT_SYSTEM_PROMPT).toMatch(/never names, or claims to be from, any other company/);
  });

  it('falls back to "the assistant for <business>" when the brief has no agent name', () => {
    const lines = identitySection({
      businessName: "Joe's Restaurant",
      brief: briefSchema.parse({}),
    });
    expect(lines).toContain("It introduces itself as the assistant for Joe's Restaurant.");
  });

  it('carries the W1 industry when there is one and nothing when there is not', () => {
    expect(buildUserPrompt({ ...CONTEXT, industry: 'restaurant' })).toContain(
      '- Industry: restaurant',
    );
    expect(buildUserPrompt({ ...CONTEXT, industry: null })).not.toContain('- Industry:');
    expect(buildUserPrompt({ ...CONTEXT, industry: '  ' })).not.toContain('- Industry:');
  });

  it('says nothing about knowledge when the agent has none', () => {
    expect(knowledgeSection([])).toEqual([]);
    expect(buildUserPrompt(CONTEXT)).not.toContain('# What the agent can look up');
  });

  it('names the menu, the rules for it, and the other sources', () => {
    const user = buildUserPrompt({
      ...CONTEXT,
      knowledge: [
        { name: 'Opening hours', role: null },
        { name: 'Summer menu.pdf', role: 'menu' },
      ],
    });
    expect(user).toContain('# What the agent can look up');
    expect(user).toContain('  - The menu (Summer menu.pdf)');
    expect(user).toContain('  - Opening hours');
    expect(user).toMatch(/not on the menu, say it is not on the menu/);
    expect(user).toMatch(/never invent a dish, a price or an ingredient/);
  });

  it('lists ordinary sources without the menu rules', () => {
    const lines = knowledgeSection([{ name: 'FAQ page', role: null }]);
    expect(lines.join('\n')).toContain('  - FAQ page');
    expect(lines.join('\n')).not.toMatch(/menu/i);
  });
});

/*
 * The closing line (26 Oct 2026, ADR 0012). A restaurant agent said "Thank you for calling
 * Spice Garden Restaurant" straight after a reservation read-back, and again after an
 * answer about parking: every template ended "confirm the details → close politely" and
 * the skeleton's ending was a bare `{closing_line}`. The model wrote exactly that.
 */
describe('the closing line', () => {
  const ALL = ['receptionist', 'appointment', 'afterhours', 'lead_qual', 'faq_support', 'restaurant', 'custom'];

  it('no template closes the call as the step after a task', () => {
    for (const id of ALL) {
      const steps = loadTemplate(id).steps;
      expect(steps, id).not.toContain('Close politely');
      const anythingElse = steps.findIndex((step) => /anything else/i.test(step));
      const goodbye = steps.findIndex((step) => /thank them for calling/i.test(step));
      expect(anythingElse, `${id}: asks whether there is anything else`).toBeGreaterThan(-1);
      expect(goodbye, `${id}: says goodbye only after that`).toBe(anythingElse + 1);
      expect(steps[goodbye], id).toMatch(/only once the caller says there is nothing else/i);
    }
  });

  it('the restaurant asks for anything else after the read-back, not a goodbye', () => {
    const steps = loadTemplate('restaurant').steps;
    const readBack = steps.findIndex((step) => /confirm the details back/i.test(step));
    expect(steps[readBack + 1]).toMatch(/anything else/i);
  });

  it('the user turn says when the closing line is said, whatever skeleton the stack row carries', () => {
    const v1Ending = APPENDIX_B_SKELETON.replace(/## Ending\n.*$/s, '## Ending\n{closing_line}');
    const prompt = buildUserPrompt({ ...CONTEXT, template: loadTemplate('restaurant'), skeleton: v1Ending });
    expect(prompt).toContain(closingSection().join('\n'));
    expect(prompt).toMatch(/Finishing one task is not the end of the call/);
    expect(prompt).toMatch(/says the closing line only\s+once the caller says they need nothing else/);
    expect(prompt).toMatch(/ends the call in the same\s+turn/);
  });

  it('the compiled-in skeleton ties the ending to the caller, not to the read-back', () => {
    expect(APPENDIX_B_SKELETON).not.toContain('before ending');
    expect(APPENDIX_B_SKELETON).toMatch(/then ask whether there is anything else/);
    expect(APPENDIX_B_SKELETON).toMatch(/## Ending\nOnly once the caller says there is nothing else or says goodbye: \{closing_line\} End the call in the same turn\./);
  });
});

// BUG-005: the staff transfer number reached the model through the brief and the
// skeleton, and the agent read it aloud. Neither turn may carry it.
describe('staff transfers in the generation turns', () => {
  it('never hands the model the transfer number, in the user turn or the feedback turn', () => {
    const user = buildUserPrompt(CONTEXT);
    const feedback = buildFeedbackPrompt({ brief: BRIEF, prompt: 'You are Sophie.', greeting: 'Hello', feedback: 'Be quicker.', primaryLanguage: 'en-US' });
    for (const turn of [user, feedback]) {
      expect(turn).not.toMatch(/5145550123|514.?555.?0123/);
      expect(turn).toContain('# Transfers');
      expect(turn).toContain('Would you like me to transfer you to our staff?');
      expect(turn).toMatch(/never reads out a staff phone\s+number/);
    }
  });

  it('says what to do when the transfer cannot happen', () => {
    expect(transferSection(BRIEF).join(' ')).toMatch(/does not go through.*offers to take a\s+message/);
  });

  it('adds nothing about transfers for an agent that cannot transfer', () => {
    const noTransfer = { ...BRIEF, handoff_rules: [{ condition: 'After hours', action: 'take_message' as const }] };
    expect(transferSection(noTransfer)).toEqual([]);
    expect(buildUserPrompt({ ...CONTEXT, brief: noTransfer })).not.toContain('# Transfers');
  });
});

// BUG-007: asked for vegetarian dishes, the agent read the whole menu with prices and drinks.
describe('menu listing rules', () => {
  it('asks for three or four items and an offer of more when there is a menu', () => {
    const lines = knowledgeSection([{ name: 'Dinner menu', role: 'menu' }]).join(' ');
    expect(lines).toMatch(/at most three or four items/);
    expect(lines).toMatch(/ask whether they would like to hear more/);
    expect(lines).toMatch(/whole list only when the caller asks for all of it/);
    expect(lines).toMatch(/no drinks when the caller asked about food/);
    expect(lines).toMatch(/price only when the caller asks/);
    // Still never invented.
    expect(lines).toMatch(/never invent a dish, a price or an ingredient/);
  });

  it('asks the same of a W2 document, and keeps the "do not copy it" rule', () => {
    const lines = documentsSection([{ name: 'menu.pdf', text: 'Margherita 14\nHouse red 9', truncated: false }] as never).join('\n');
    expect(lines).toMatch(/at most three or four items/);
    expect(lines).toMatch(/do NOT copy their contents/);
  });

  it('says nothing about menus to an agent without one', () => {
    expect(knowledgeSection([{ name: 'FAQ page', role: null }]).join(' ')).not.toMatch(/three or four/);
  });
});

/*
 * §9.7 (ADR 0038, audit G-18): the generation and feedback turns name every variable the
 * phone system fills in, so a script can use them instead of hard-coding the hours.
 */
describe('the call variables in the generation and feedback turns', () => {
  const ALL = ['{{business_name}}', '{{agent_name}}', '{{caller_number}}', '{{current_time}}', '{{business_open}}', '{{next_open_time}}', '{{primary_language}}'];

  it('lists all seven, double braces included, in both turns', () => {
    const generation = buildUserPrompt(CONTEXT);
    const feedback = buildFeedbackPrompt({ brief: BRIEF, prompt: 'You are Sophie.', greeting: null, feedback: 'Mention our closing time', primaryLanguage: 'en-US' });
    for (const variable of ALL) {
      expect(generation, variable).toContain(variable);
      expect(feedback, variable).toContain(variable);
    }
  });

  it('tells the model they are not skeleton placeholders to fill with a value', () => {
    const section = callVariablesSection().join('\n');
    expect(section).toMatch(/not skeleton\s+placeholders/);
    expect(section).toMatch(/never replace them with a value or invent one/);
    expect(section).toMatch(/after-hours .* depends on \{\{business_open\}\}/);
  });

  it('keeps the brief last (ADR 0009 caching order) with the section in place', () => {
    const user = buildUserPrompt(CONTEXT);
    expect(user.indexOf('# Call variables')).toBeLessThan(user.indexOf('# The brief'));
  });
});


/*
 * 2 Dec, staging (call_fb25f6bf427f83729a1d87c185b): booking on and published, the
 * regenerated Appointment Request script still said "Collect two preferred days and times",
 * "Never confirm a slot as booked — only the team confirms it" and "a person from the team
 * will call back to confirm the slot", and the agent booked nothing.
 */
describe('booking in the generation turns', () => {
  const appointment = () => loadTemplate('appointment');

  it('tells the generator the agent books, and to write nothing that contradicts it', () => {
    const user = buildUserPrompt({ ...CONTEXT, template: appointment(), booking: true });
    expect(user).toContain('# Appointments');
    expect(user).toMatch(/ask for the one day and time the caller would like, never for two preferred or alternative/);
    expect(user).toMatch(/never write that the agent cannot book or confirm a slot, or that the team will call back/);
    expect(user).toMatch(/add a warning asking the\s+customer to update that part of the brief/);
  });

  it('drops the appointment template\'s message-taking steps and rules when booking is on', () => {
    const user = buildUserPrompt({ ...CONTEXT, template: appointment(), booking: true });
    expect(user).not.toMatch(/Collect two preferred days and times/);
    expect(user).not.toMatch(/a person will call to confirm the slot/);
    expect(user).not.toMatch(/Never confirm a slot as booked/);
    expect(user).not.toMatch(/Always collect two alternative times/);
    expect(user).toMatch(/\d\. Ask which day and time the caller would like/);
    expect(user).toMatch(/\d\. Ask which service the appointment is for/);
    expect(user).toMatch(/Only once the caller says there is nothing else/);
  });

  it('leaves the template exactly as it is when booking is off', () => {
    const user = buildUserPrompt({ ...CONTEXT, template: appointment() });
    expect(user).not.toContain('# Appointments');
    expect(user).toMatch(/Collect two preferred days and times/);
    expect(user).toMatch(/Never confirm a slot as booked/);
    expect(bookingSection(false)).toEqual([]);
  });

  it('drops a "will confirm by text" line too, and tells the generator a booking needs no confirming (2 Dec QA)', () => {
    const t = { steps: ['Ask which service', 'Say the front desk will confirm by text within two hours'], rules: ['The front desk will confirm by SMS.', 'Be warm.'] };
    expect(templateWithBooking(t)).toEqual({ steps: ['Ask which service', 'Confirm the details back to the caller'], rules: ['Be warm.'] });
    expect(bookingSection(true).join(' ')).toMatch(/call back or text to confirm the slot, the closing line included/);
  });

  it('tells the generator the booking steps take the email, and to write no second confirmation (3 Dec QA)', () => {
    const section = bookingSection(true).join(' ');
    expect(section).toMatch(/ask for the caller's name and for an email address to send the invitation to/);
    expect(section).toMatch(/Do not write a step that reads the whole appointment back for a second confirmation before it is booked/);
  });

  it('changes nothing in a template with no booking lines', () => {
    const receptionist = loadTemplate('receptionist');
    expect(templateWithBooking(receptionist)).toEqual({ steps: receptionist.steps, rules: receptionist.rules });
  });

  it('is in the feedback turn too, so a patch does not bring the old steps back', () => {
    const input = { brief: BRIEF, prompt: 'You are Sophie.', greeting: null, feedback: 'Be warmer', primaryLanguage: 'en-US' };
    expect(buildFeedbackPrompt({ ...input, booking: true })).toContain('# Appointments');
    expect(buildFeedbackPrompt(input)).not.toContain('# Appointments');
  });
});
