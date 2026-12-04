/**
 * The way in while Meta has not approved publik's app: the creator makes their
 * OWN Meta app, generates a token for their own Instagram account in the Meta
 * dashboard, and pastes it here. publik still hosts chatmany for them in the
 * cloud. The app shows this only after Instagram refused a connect.
 */

export const OWN_APP_TITLE = "Instagram has not approved publik yet";

export const OWN_APP_BODY =
  "Meta still reviews publik’s app, so Instagram refuses new accounts. You can connect now with your own Meta app. It is free and takes about 10 minutes. publik still hosts chatmany for you in the cloud.";

/** A long-lived Instagram token: letters, digits and a few marks, no spaces (publik checks again). */
export const TOKEN_SHAPE = /^[A-Za-z0-9_\-.|]{20,1024}$/;

export const TOKEN_SHAPE_TEXT = "That is not a full token. Copy the whole token from your Meta app and paste it again.";

export const TOKEN_REFUSED_TEXT = "Instagram did not accept that token. Generate a new token in your Meta app and paste the whole token.";

export const TOKEN_PERMISSION_TEXT =
  "That token cannot read comments or send messages. In your Meta app, add the comments and messages permissions, then generate a new token.";

export const OWN_APP_STEP_1 = "Use any AI agent that can use your browser, for example Claude in Chrome or ChatGPT agent. It makes the Meta app with you. You sign in yourself.";

export const OWN_APP_STEP_2 = "Paste the token from your Meta app. publik checks it with Instagram and keeps it encrypted. This app does not keep it.";

/** What the creator gives to an AI agent that can use their browser. It names no agent. */
export const OWN_APP_PROMPT = `Help me make my own Meta app so that chatmany can answer comments on my Instagram account. Use my browser. I sign in myself: do not type my passwords and do not ask me for them.

The goal: one long-lived Instagram access token for my own Instagram account, made in my own Meta app. I paste that token into the chatmany app. The Meta app stays in Development mode. It needs no App Review, because it is only for my own account.

Before you start, check with me:
- My Instagram account is a Professional account (Creator or Business). If it is a personal account, tell me to switch first: Instagram app > Settings > Account type and tools.
- I am signed in to facebook.com and instagram.com in this browser.

Steps:
1. Open https://developers.facebook.com/apps and register as a Meta developer if Meta asks.
2. Create an app. Use case: "Manage messaging & content on Instagram" (it can be under "Other" or "Content management"). App name: "chatmany" and my name. A business portfolio is not needed.
3. In the app dashboard, open Use cases > Instagram > "API setup with Instagram login" (Meta can also call it "Instagram business login"). If you only see Facebook login, the app has the wrong use case: add the Instagram use case.
4. Make sure the app has these three permissions: instagram_business_basic, instagram_business_manage_messages, instagram_business_manage_comments. Add them if they are missing.
5. In "Generate access tokens", click "Add account". I sign in to my Instagram account and allow all permissions.
6. If Instagram says "Insufficient Developer Role": open App roles > Roles > Add People > Instagram Tester and add my Instagram username. Then I accept the invite at instagram.com > Settings > Apps and websites > Tester invites (on a computer). Then do step 5 again.
7. Click "Generate token" next to my account. Meta shows the token one time.
8. Stop there. Tell me to click Copy and to paste the token into the chatmany app, in the field "Your Instagram token". Do not read the token, do not write it in the chat, and do not save it in a file.

Meta changes this dashboard often. If a name is different, find the nearest match and tell me what you chose. Do not publish the app, do not start App Review, and do not set up webhooks: chatmany does not need them.`;
