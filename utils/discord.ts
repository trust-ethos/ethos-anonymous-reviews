// Discord webhook notifications for anonymous reviews
// Sends notifications without revealing user identity

import { isXHandle, safeErrorCode } from "./security.ts";

interface DiscordWebhookPayload {
  content?: string;
  embeds?: DiscordEmbed[];
  allowed_mentions: { parse: string[] };
}

// Sent with every webhook message: Discord then pings nobody, whatever the
// text says (@everyone, @here, a role or a user).
const NO_MENTIONS = { parse: [] as string[] };

interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: DiscordEmbedField[];
  timestamp?: string;
  footer?: {
    text: string;
  };
}

interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

interface ReviewNotificationData {
  sentiment: "negative" | "neutral" | "positive";
  title: string;
  description: string;
  reviewerReputationLevel: string;
  targetUsername: string;
  transactionHash: string;
  reviewId?: string;
}

interface SlashNotificationData {
  title: string;
  description: string;
  reviewerReputationLevel: string;
  targetUsername: string;
}

// Discord color codes
const SENTIMENT_COLORS = {
  positive: 0x22c55e,  // Green
  neutral: 0xeab308,   // Yellow
  negative: 0xef4444,  // Red
};

// Get Discord webhook URL from environment
function getDiscordWebhookUrl(): string | null {
  return Deno.env.get("DISCORD_WEBHOOK_URL") || null;
}

// Check if Discord notifications are enabled
function isDiscordNotificationsEnabled(): boolean {
  return Deno.env.get("ENABLE_DISCORD_NOTIFICATIONS") !== "false" && !!getDiscordWebhookUrl();
}

// Create Discord embed for review notification
function createReviewEmbed(data: ReviewNotificationData): DiscordEmbed {
  const sentimentText = data.sentiment.charAt(0).toUpperCase() + data.sentiment.slice(1);
  const basescanUrl = `https://basescan.org/tx/${data.transactionHash}`;
  
  const embed: DiscordEmbed = {
    title: `New ${sentimentText} Anonymous Review`,
    description: `A **Reputable+** user left an anonymous review for **@${data.targetUsername}**`,
    color: SENTIMENT_COLORS[data.sentiment],
    fields: [
      {
        name: "Reviewer Level",
        value: "Reputable+",
        inline: true
      },
      {
        name: "Sentiment",
        value: sentimentText,
        inline: true
      },
      {
        name: "Review Title",
        value: data.title.length > 256 ? data.title.substring(0, 253) + "..." : data.title,
        inline: false
      },
      {
        name: "Review Description",
        value: data.description.length > 1000 ? data.description.substring(0, 997) + "..." : data.description,
        inline: false
      },
      {
        name: "Blockchain Transaction",
        value: `[View on BaseScan](${basescanUrl})`,
        inline: true
      }
    ],
    timestamp: new Date().toISOString(),
    footer: {
      text: "Ethos Anonymous Reviews"
    }
  };

  // Add review link if available
  if (data.reviewId) {
    embed.fields!.push({
      name: "Ethos Review",
      value: `[View on Ethos](https://app.ethos.network/activity/review/${data.reviewId})`,
      inline: true
    });
  }

  return embed;
}

// Send simple Discord notification with just the review URL
export async function sendSimpleDiscordNotification(reviewUrl: string): Promise<void> {
  const webhookUrl = Deno.env.get("DISCORD_WEBHOOK_URL");
  const enabled = Deno.env.get("ENABLE_DISCORD_NOTIFICATIONS") === "true";
  
  if (!enabled || !webhookUrl) {
    console.log("📢 Discord notifications disabled or webhook URL not configured");
    return;
  }

  const payload: DiscordWebhookPayload = {
    content: reviewUrl,
    allowed_mentions: NO_MENTIONS,
  };

  // What went wrong, as a status or a code only: a fetch error can carry the
  // webhook address, a secret, and Discord's answer is not ours to log.
  let failure: { status: number } | { code: string };
  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (response.ok) {
      console.log("✅ Simple Discord notification sent successfully");
      return;
    }
    await response.body?.cancel();
    failure = { status: response.status };
  } catch (error) {
    failure = { code: safeErrorCode(error) };
  }

  console.error("❌ Failed to send Discord notification:", failure);
  // Still rejects, with a new error that holds the status or the code and
  // nothing of the one that was caught.
  throw Object.assign(new Error("Discord webhook failed"), failure);
}

// Send Discord webhook notification
export async function sendReviewNotification(data: ReviewNotificationData): Promise<boolean> {
  // Check if notifications are enabled
  if (!isDiscordNotificationsEnabled()) {
    console.log("📢 Discord notifications disabled, skipping notification");
    return false;
  }

  const webhookUrl = getDiscordWebhookUrl();
  if (!webhookUrl) {
    console.log("⚠️ Discord webhook URL not configured");
    return false;
  }

  // The target goes into the message text and a link: only an X handle may.
  if (!isXHandle(data.targetUsername)) {
    console.log("⚠️ Discord notification skipped: target is not an X handle");
    return false;
  }

  try {
    const embed = createReviewEmbed(data);
    const profileUrl = `https://app.ethos.network/profile/x/${data.targetUsername}`;
    
    // Put the URL on its own line for better Discord unfurling
    // Discord unfurling works better when the URL is separated and not formatted as markdown
    const payload: DiscordWebhookPayload = {
      content: `📋 **New Anonymous Review for @${data.targetUsername}**\n\n${profileUrl}`,
      embeds: [embed],
      allowed_mentions: NO_MENTIONS,
    };

    console.log("📢 Sending Discord notification for new review:", {
      sentiment: data.sentiment,
      target: data.targetUsername,
      hasReviewId: !!data.reviewId,
      profileUrl: profileUrl
    });

    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (response.ok) {
      console.log("✅ Discord notification sent successfully");
      return true;
    } else {
      // Only the status: Discord's answer is not ours to log.
      await response.body?.cancel();
      console.error("❌ Discord webhook failed:", { status: response.status });
      return false;
    }
  } catch (error) {
    // Only a code: a fetch error can carry the webhook address, a secret.
    console.error("❌ Error sending Discord notification:", { code: safeErrorCode(error) });
    return false;
  }
}

// Test Discord webhook (useful for setup verification)
export async function testDiscordWebhook(): Promise<boolean> {
  if (!isDiscordNotificationsEnabled()) {
    console.log("❌ Discord notifications are disabled");
    return false;
  }

  const testData: ReviewNotificationData = {
    sentiment: "positive",
    title: "Test Review Notification",
    description: "This is a test notification to verify Discord webhook configuration. The profile link above should unfurl to show a nice card preview of the reviewed person's Ethos profile.",
    reviewerReputationLevel: "reputable",
    targetUsername: "kairosagent", // Using a real Ethos profile that should have proper metadata
    transactionHash: "0x1234567890abcdef1234567890abcdef12345678",
    reviewId: "123"
  };

  console.log("🧪 Sending test Discord notification...");
  return await sendReviewNotification(testData);
}

// Heads the embed's description, so a reader can tell that everything under
// it is the requester's own text and not the app's.
const SLASH_DESCRIPTION_LABEL = "**Slash Description** (the requester's own words):\n";

// Create Discord embed for slash notification
function createSlashEmbed(data: SlashNotificationData): DiscordEmbed {
  const embed: DiscordEmbed = {
    title: "🔥 New Slash Request",
    // The whole text, never cut: this message is the only copy of the request.
    // It goes in the embed's description, where Discord takes 4,096 characters
    // (a field takes 1,024) and the route accepts 2,000. Text Discord would
    // not take is refused by Discord and the route then answers that the
    // request was not sent, so nothing is ever lost quietly.
    description: SLASH_DESCRIPTION_LABEL + data.description,
    color: 0xef4444, // Red color for slash requests
    fields: [
      {
        name: "Requester Level",
        value: "Reputable+",
        inline: true
      },
      {
        name: "Target User",
        value: `@${data.targetUsername}`,
        inline: true
      },
      {
        name: "Slash Title",
        value: data.title.length > 256 ? data.title.substring(0, 253) + "..." : data.title,
        inline: false
      },
      {
        name: "Action Required",
        value: "This slash request needs manual review and processing.",
        inline: false
      }
    ],
    timestamp: new Date().toISOString(),
    footer: {
      text: "Ethos Anonymous Reviews - Slash Request"
    }
  };

  return embed;
}

// Send Discord webhook notification for slash requests
export async function sendSlashNotification(data: SlashNotificationData): Promise<boolean> {
  // Check if notifications are enabled
  if (!isDiscordNotificationsEnabled()) {
    console.log("📢 Discord notifications disabled, skipping slash notification");
    return false;
  }

  const webhookUrl = getDiscordWebhookUrl();
  if (!webhookUrl) {
    console.log("⚠️ Discord webhook URL not configured");
    return false;
  }

  // The target goes into the message text and a link: only an X handle may.
  if (!isXHandle(data.targetUsername)) {
    console.log("⚠️ Discord notification skipped: target is not an X handle");
    return false;
  }

  try {
    const embed = createSlashEmbed(data);
    const profileUrl = `https://app.ethos.network/profile/x/${data.targetUsername}`;
    
    // Put the URL on its own line for better Discord unfurling
    const payload: DiscordWebhookPayload = {
      content: `🔥 **New Slash Request for @${data.targetUsername}**\n\n${profileUrl}`,
      embeds: [embed],
      allowed_mentions: NO_MENTIONS,
    };

    console.log("📢 Sending Discord notification for slash request:", {
      target: data.targetUsername,
      profileUrl: profileUrl
    });

    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (response.ok) {
      console.log("✅ Discord slash notification sent successfully");
      return true;
    } else {
      // Only the status: Discord's answer is not ours to log.
      await response.body?.cancel();
      console.error("❌ Discord slash webhook failed:", { status: response.status });
      return false;
    }
  } catch (error) {
    // Only a code: a fetch error can carry the webhook address, a secret.
    console.error("❌ Error sending Discord slash notification:", { code: safeErrorCode(error) });
    return false;
  }
} 