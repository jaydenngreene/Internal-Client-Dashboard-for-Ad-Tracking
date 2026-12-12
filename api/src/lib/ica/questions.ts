// The ICA questionnaire (E:\\GCG Internal Docs\\ICA_Questionnaire.docx), as the
// web form clients fill in. Ids are stable: answers are stored by id.
export interface IcaQuestion { id: string; label: string; help: string }
export interface IcaSection { title: string; intro: string; questions: IcaQuestion[] }

export const ICA_SECTIONS: IcaSection[] = [
  {
    "title": "General Discovery & Pain Points",
    "intro": "Help us understand the real challenges your clients face and what holds them back.",
    "questions": [
      {
        "id": "q1",
        "label": "What are the most common challenges or misconceptions people bring to you in your line of work?",
        "help": "Think about the top 3–5 things you hear repeatedly before someone works with you."
      },
      {
        "id": "q2",
        "label": "What myths or misinformation do people in your audience often believe about your industry or the results they expect?",
        "help": "What false beliefs do most people hold that your work helps correct?"
      },
      {
        "id": "q3",
        "label": "What concerns or problems do your customers worry about most before working with you or buying from you?",
        "help": "What’s going through their head right before they make a decision?"
      },
      {
        "id": "q4",
        "label": "What are the biggest pain points or hesitations people have before deciding to work with you or use your products/services?",
        "help": "What makes them pause, stall, or say “let me think about it”?"
      }
    ]
  },
  {
    "title": "Customer & Client Stories",
    "intro": "Real stories are the foundation of powerful marketing. Share as much detail as you can.",
    "questions": [
      {
        "id": "q5",
        "label": "Can you share a story where someone felt unsure, overwhelmed, or stuck — but your product/service helped create a positive outcome?",
        "help": "Include what they were struggling with before, what changed, and how they felt after."
      },
      {
        "id": "q6",
        "label": "What’s one of the toughest customer or client challenges you’ve ever dealt with and how did you help solve it?",
        "help": "Don’t shy away from the difficulty. The harder it was, the more powerful the story."
      },
      {
        "id": "q7",
        "label": "What is one of the easiest or most memorable wins or transformations that clearly shows the value of what you offer?",
        "help": "A quick win or “aha moment” that made you proud of what you do."
      }
    ]
  },
  {
    "title": "Your Process & Differentiation",
    "intro": "What makes you different? This section helps us position you in a way competitors can’t copy.",
    "questions": [
      {
        "id": "q8",
        "label": "Do you use any specific methods, systems, tools, or processes that make your work or business unique?",
        "help": "Any proprietary frameworks, signature approaches, or things you do that others don’t?"
      },
      {
        "id": "q9",
        "label": "How did you get started in your field, and what’s the story behind what you do today?",
        "help": "Your origin story matters. What led you here? What drives you to keep doing this?"
      },
      {
        "id": "q10",
        "label": "What makes your approach, product, or service different from others in your industry?",
        "help": "If a potential client asked “why you over everyone else?” What would your honest answer be?"
      }
    ]
  },
  {
    "title": "Business, Funnels & Marketing",
    "intro": "Understanding what’s working (and what hasn’t) helps us build on your momentum.",
    "questions": [
      {
        "id": "q11",
        "label": "What is your specific niche, industry, or area of expertise?",
        "help": "Be as specific as possible. “Health” is too broad. “Weight loss for women over 40 who hate the gym” is perfect."
      },
      {
        "id": "q12",
        "label": "What type of funnels, customer journeys, or sales processes have you used so far that helped you find success?",
        "help": "E.g., DMs, referrals, webinars, email sequences, paid ads, organic content, sales calls, etc."
      },
      {
        "id": "q13",
        "label": "Are there any funnels or customer pathways you’ve been thinking about trying to increase your results or reach more people?",
        "help": "What’s on your radar that you haven’t built yet?"
      },
      {
        "id": "q14",
        "label": "What type of customers or clients typically get the best results from what you offer?",
        "help": "Describe your dream client. What mindset, situation, or characteristics do they have?"
      },
      {
        "id": "q15",
        "label": "What kind of content, messaging, or promotions have resonated the most with your audience so far?",
        "help": "What posts, emails, or ads got the most engagement, DMs, or sales?"
      },
      {
        "id": "q16",
        "label": "What objections, concerns, or hesitations do people commonly express before choosing to buy from you?",
        "help": "What do people say right before they say yes or right before they say no?"
      },
      {
        "id": "q17",
        "label": "What kind of feedback, compliments, or positive comments do you hear most often from customers/clients?",
        "help": "Copy the exact words they use when they rave about you. Their language is gold."
      }
    ]
  },
  {
    "title": "Your Offer, Products & Packages",
    "intro": "Give us every detail. The more specific you are here, the sharper your strategy will be.",
    "questions": [
      {
        "id": "q18",
        "label": "What do you currently sell? (Products, services, digital offers, programs, physical goods, etc.)",
        "help": "List everything you offer, even if you’re not actively promoting all of it right now."
      },
      {
        "id": "q19",
        "label": "What are the different packages, variations, or tiers you offer — and what is included in each?",
        "help": "Break down each option: what’s included, what’s different, and what makes each tier worth it."
      },
      {
        "id": "q20",
        "label": "How do your pricing, deliverables, features, or value differ between the options?",
        "help": "What does someone get at each level that they don’t get at the one below it?"
      },
      {
        "id": "q21",
        "label": "If you offer multiple products/services, how do they fit together within your overall business?",
        "help": "Is there a natural progression or journey from one offer to the next? What’s the big picture?"
      }
    ]
  },
  {
    "title": "Personal Touch",
    "intro": "Your ‘why’ matters. This section helps us build a brand that feels real, not robotic.",
    "questions": [
      {
        "id": "q22",
        "label": "What do you enjoy most about the work you do or the people you serve?",
        "help": "What gets you out of bed excited? What moment in your work makes everything feel worth it?"
      },
      {
        "id": "q23",
        "label": "How do you want customers or clients to feel after using your product or service, or after working with you?",
        "help": "Not just the result — the feeling. What emotional transformation do you want them to experience?"
      },
      {
        "id": "q24",
        "label": "What do you NOT want in your clients or customers?",
        "help": "Be honest. What attitudes, behaviors, or expectations make someone a poor fit for you?"
      }
    ]
  },
  {
    "title": "Marketing & Platform Intelligence",
    "intro": "This section gives us the technical context we need to build your strategy across the right channels.",
    "questions": [
      {
        "id": "q25",
        "label": "Where are you currently most active or trying to grow?",
        "help": "List every platform and include your handle or link if you have one. E.g., Instagram @handle, YouTube, TikTok, email list, podcast, etc."
      },
      {
        "id": "q26",
        "label": "What is the PRIMARY platform you want to focus on for lead generation or sales?",
        "help": "If you could only grow one channel right now, which one would it be and why?"
      },
      {
        "id": "q27",
        "label": "How would you describe your brand’s voice and tone?",
        "help": "Use 3–5 words or a short description. E.g., bold and direct, warm and nurturing, educational and authoritative, fun and relatable."
      },
      {
        "id": "q28",
        "label": "What proof do you currently have that your offer works?",
        "help": "List everything: client testimonials, before/after results, case studies, revenue numbers, certifications, press features, years of experience, social proof, etc."
      },
      {
        "id": "q29",
        "label": "Who are your top 2–3 competitors or alternatives your audience might consider instead of you?",
        "help": "Include their name and what they offer if you know it. Can be direct competitors or indirect alternatives like DIY or free resources."
      },
      {
        "id": "q30",
        "label": "What is your #1 marketing goal right now?",
        "help": "E.g., generating new leads, closing more sales, building brand awareness, growing your audience, establishing authority, or building a community."
      },
      {
        "id": "q31",
        "label": "Approximately what price point is your primary or most important offer?",
        "help": "E.g., under $100, $100–$500, $500–$1,000, $1,000–$5,000, $5,000+. This helps us calibrate the funnel strategy to match how your buyer makes decisions."
      },
      {
        "id": "q32",
        "label": "Who is your target audience? Describe them as specifically as you can.",
        "help": "Think about: age range, gender, income level, life stage, job or role, location, what they’re struggling with, and what they want most."
      },
      {
        "id": "q33",
        "label": "What is the core transformation or result your offer delivers?",
        "help": "Complete this: “My clients/customers go from _______ to _______ when they work with me / use my product.” Be as specific and measurable as possible."
      }
    ]
  }
]

export const ICA_QUESTIONS: IcaQuestion[] = ICA_SECTIONS.flatMap((s) => s.questions)
