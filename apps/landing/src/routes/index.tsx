import { createFileRoute } from "@tanstack/react-router";
import {
  ChannelPosts,
  ChatWall,
  Computers,
  Panel,
  PhoneTabs,
  Question,
  UsageLimit,
} from "@/components/panels";
import { DownloadButton, Footer, Header, LastWord, Tones } from "@/components/parts";
import { AppWindow, FIRST_STILLS, PhoneChannel } from "@/components/scene";
import { Shop } from "@/components/shop";

const INTRO =
  "Tell the coordinator what you need. It puts Claude Code, Codex and Gemini to work, then reports back.";

export const Route = createFileRoute("/")({
  head: () => ({
    links: FIRST_STILLS.map((still) => ({
      rel: "preload",
      as: "image",
      fetchPriority: "high" as const,
      ...still,
    })),
  }),
  component: Landing,
});

/** The claim and the whole app at work, then what a day with a swarm is like. */
function Landing() {
  const page = "mx-auto max-w-[1280px] px-5 sm:px-8";
  return (
    <div className="landing">
      <Header className={page} />
      <main className={page}>
        <section className="flex flex-col gap-y-5 pt-2 sm:pt-5 lg:grid lg:grid-cols-[1fr_440px] lg:items-end lg:gap-y-7">
          <h1 className="type-display hero-title text-white">
            <Tones lines={["A swarm of agents.", "One channel."]} />
          </h1>
          {/* A phone shows the button and the app first; the sentence follows them. */}
          <div className="contents lg:block">
            <p className="type-body order-last text-(--secondary-text) sm:order-none">{INTRO}</p>
            <div className="lg:mt-5">
              <DownloadButton />
            </div>
          </div>
          <div className="lg:col-span-2">
            <AppWindow
              alt="The Deus window. The sidebar lists eleven workspaces in three projects. The autumn-launch channel shows the coordinator’s reports and an open question."
              className="mx-auto hidden rounded-2xl border border-(--line) sm:block"
            />
            <PhoneChannel
              alt="The autumn-launch channel in the iPhone app, with the coordinator’s reports"
              className="product-phone mx-auto sm:hidden"
            />
          </div>
        </section>

        <section
          aria-label="What you get"
          className="mt-20 grid gap-4 sm:mt-24 sm:gap-5 lg:grid-cols-12"
        >
          <article className="pour relative overflow-hidden rounded-3xl border border-(--line) bg-(--panel) lg:col-span-12">
            <ChatWall />
            <div className="relative grid gap-7 p-5 pt-0 sm:p-8 sm:pt-0 lg:grid-cols-[5fr_7fr] lg:items-end">
              <div>
                <h2 className="type-display text-white">
                  <Tones lines={["Ten chats.", "One to read."]} />
                </h2>
                <p className="type-body mt-4 max-w-[40ch] text-(--secondary-text)">
                  The coordinator hears from every agent and posts what you need to know.
                </p>
                <p className="type-label mt-4 w-fit rounded-full border border-(--line) px-2.5 py-0.5 text-(--tertiary)">
                  Experimental
                </p>
              </div>
              <div className="overflow-hidden rounded-2xl border border-(--line) bg-(--panel) pt-3 pr-3">
                <ChannelPosts />
              </div>
            </div>
          </article>

          <Panel
            title="Answer in one tap."
            text="When an agent needs a decision, the channel gives you the options."
            className="lg:col-span-7"
          >
            <div className="my-auto p-3 sm:px-6 sm:pb-5">
              <Question />
            </div>
          </Panel>

          <Panel
            title="Leave your desk."
            text="Answer agents and check changes from your iPhone, paired with your Mac."
            className="lg:col-span-5 lg:row-span-2"
          >
            <PhoneTabs />
          </Panel>

          <Panel
            title="Sleep through the usage&nbsp;limit."
            text="The chat can pick up by itself after the reset."
            className="lg:col-span-7"
          >
            <UsageLimit />
          </Panel>

          <Panel
            title="Pick a computer."
            text="Agents run on your Mac, a Linux machine or in the cloud."
            className="lg:col-span-4"
          >
            <Computers />
          </Panel>

          <Panel
            title="Try it before you merge&nbsp;it."
            text="The app runs beside the chat that’s building it."
            className="lg:col-span-8"
          >
            <Shop />
          </Panel>
        </section>

        <section className="flex flex-col items-center pt-32 pb-28 text-center sm:pt-44 sm:pb-40">
          <h2 className="type-display text-white">You’re still the boss.</h2>
          <LastWord className="mt-9 w-full max-w-[480px] sm:mt-11" />
          <p className="type-lead mt-9 text-(--secondary-text) sm:mt-11">
            Deus is open source and works with the agent accounts you already have.
          </p>
          <div className="mt-6">
            <DownloadButton />
          </div>
        </section>
      </main>
      <div className={page}>
        <Footer />
      </div>
    </div>
  );
}
