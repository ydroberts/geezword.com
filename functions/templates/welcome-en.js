// English welcome series: the wording members receive.
//
// Each email is plain data; functions/welcome.js turns it into HTML and text.
// `afterDays` counts from the previous email (the first goes out on joining).
// To add another language later, create welcome-ti.js / welcome-am.js in this
// shape from an approved translation and register it in functions/welcome.js.
"use strict";

const SITE = "https://www.geezword.com";

module.exports = [
  {
    afterDays: 0,
    subject: "Welcome to the Geezword Community",
    preheader: "Thank you for joining. Here is what to expect, and a first place to look.",
    blocks: [
      { p: "Welcome to the Geezword Community, and thank you for joining us." },
      { p: "Geezword brings together people and families who want to learn, preserve and use Tigrinya, Amharic and Geez." },
      { p: "As a member, you will hear from us about:" },
      {
        list: [
          "New learning resources and lessons",
          "Geezword books, apps, games and keyboards",
          "Demonstrations and community events",
          "Important Geezword announcements",
        ],
      },
      { p: "Over the next week I will send you two more short emails: one on where to begin, and one on learning together as a family or a class." },
      { button: "Explore Geezword", url: `${SITE}/` },
      { p: "If you have a question, just reply to this email. I am grateful for your support as we build resources for present and future generations." },
    ],
  },
  {
    afterDays: 3,
    subject: "Where to begin with Tigrinya, Amharic or Geez",
    preheader: "One good starting place for each language.",
    blocks: [
      { p: "People often ask where to start. Here is one good first step for each language." },
      {
        link: "Tigrinya: Tigrinya for Beginners",
        url: "https://tigrinya-for-beginners.geezword.com",
        text: "Interactive lessons, audio and quizzes. Start with the alphabet, then build to reading and everyday phrases.",
      },
      {
        link: "Amharic: Geez Lissan",
        url: "https://lissan.geezword.com",
        text: "A beginner course in 12 lessons, from greetings to numbers. You can try it as a guest.",
      },
      {
        link: "Geez and the Kidase: Sirate Kidase Tutor",
        url: "https://kidase.geezword.com",
        text: "Learn the Orthodox Tewahedo Kidase with guided text and audio. 28 lessons are free to try.",
      },
      { p: "Already know some of the letters? The free Geez Assessment shows which ones you know and what to learn next." },
      { button: "Take the free assessment", url: "https://quest.geezword.com" },
    ],
  },
  {
    afterDays: 4,
    subject: "Learning together, at home or in class",
    preheader: "Games, letter tracing and books for families and teachers.",
    blocks: [
      { p: "A language stays alive when it is shared. If you are teaching children at home, or leading a class at a church or community center, these can help." },
      {
        link: "Play: Geezword Games",
        url: `${SITE}/play`,
        text: "Learn the letters through games. Free in your browser, with no sign-up needed.",
      },
      {
        link: "Write: Geez Alphabet Tracing",
        url: "https://tracing.geezword.com",
        text: "Practice writing each letter with a finger or a mouse, on any device.",
      },
      {
        link: "Read: Geezword books",
        url: `${SITE}/books`,
        text: "Tigrinya for Beginners, and a Tigrinya letter tracing book for children and adult learners.",
      },
      { p: "Short, regular sessions work well: trace a few letters, play a game, then read together." },
      { button: "See resources for teaching", url: `${SITE}/learn#teach` },
      { p: "This is the last of our welcome emails. From here on, we will write when there is Geezword news to share." },
    ],
  },
];
