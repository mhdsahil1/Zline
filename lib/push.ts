import webpush from "web-push";
import { PushSubscription } from "./models/PushSubscription";
import { User } from "./models/User";

const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;
const email = process.env.VAPID_EMAIL || process.env.VAPID_SUBJECT || "mailto:admin@zline.com";

if (publicKey && privateKey) {
  webpush.setVapidDetails(email, publicKey, privateKey);
} else {
  console.warn("VAPID keys not configured. Web push notifications will not be sent.");
}

export interface PushPayload {
  title: string;
  body: string;
  icon?: string;
  badge?: string;
  data?: any;
}

export interface SecurePushMessageContext {
  chatId: string;
  senderId: string;
  senderName: string;
  isGroup: boolean;
  groupName?: string;
  type: "text" | "image" | "file" | "voice" | "poll";
  isEncrypted: boolean;
  content?: string;
  fileName?: string;
  pollQuestion?: string;
}

export interface RecipientPushProfile {
  _id: any;
  deleted?: boolean;
  blockedUsers?: any[];
  settings?: {
    notificationPreview?: boolean;
  };
}

/**
 * Builds a privacy-preserving notification payload for a specific recipient.
 * - Returns null when recipient is deleted or blocked in either direction.
 * - Never exposes encrypted ciphertext (nor filenames/poll text when encrypted).
 * - Hides message content when notificationPreview is false.
 */
export function buildPushNotificationForRecipient(
  recipient: RecipientPushProfile,
  senderBlockedIds: Set<string>,
  ctx: SecurePushMessageContext
): PushPayload | null {
  const recipientId = recipient._id.toString();

  if (recipient.deleted || recipientId === ctx.senderId) {
    return null;
  }

  // Bidirectional block check: suppress notifications if either party blocked the other
  if (senderBlockedIds.has(recipientId)) {
    return null;
  }
  if (recipient.blockedUsers?.some((id: any) => id.toString() === ctx.senderId)) {
    return null;
  }

  const allowPreview = recipient.settings?.notificationPreview !== false;

  if (!allowPreview) {
    return {
      title: "Zline",
      body: "New message",
      icon: "/Fevicon final.svg",
      data: { chatId: ctx.chatId },
    };
  }

  const title = ctx.isGroup ? (ctx.groupName || "Group Message") : (ctx.senderName || "Zline User");

  // Never send E2EE ciphertext or sensitive encrypted metadata to external push providers
  if (ctx.isEncrypted) {
    const encryptedBody =
      ctx.type === "image"
        ? "🔒 Encrypted photo"
        : ctx.type === "file"
        ? "🔒 Encrypted file"
        : ctx.type === "voice"
        ? "🔒 Encrypted voice message"
        : ctx.type === "poll"
        ? "🔒 Encrypted poll"
        : "🔒 Encrypted message";

    return {
      title,
      body: encryptedBody,
      icon: "/Fevicon final.svg",
      data: { chatId: ctx.chatId },
    };
  }

  let body = "";
  if (ctx.type === "image") {
    body = "📷 Photo";
  } else if (ctx.type === "file") {
    body = "📎 File: " + (ctx.fileName ? ctx.fileName.slice(0, 80) : "Attachment");
  } else if (ctx.type === "voice") {
    body = "🎤 Voice message";
  } else if (ctx.type === "poll") {
    body = "📊 Poll: " + (ctx.pollQuestion ? ctx.pollQuestion.slice(0, 100) : "New poll");
  } else {
    body = (ctx.content || "").slice(0, 120);
  }

  return {
    title,
    body,
    icon: "/Fevicon final.svg",
    data: { chatId: ctx.chatId },
  };
}

/**
 * Dispatches Web Push notifications to chat recipients while enforcing
 * encryption privacy, per-user notificationPreview settings, and block lists.
 */
export async function dispatchSecurePushNotifications(
  recipientUserIds: any[],
  ctx: SecurePushMessageContext
) {
  if (!publicKey || !privateKey || recipientUserIds.length === 0) return;

  try {
    const [senderDoc, recipients] = await Promise.all([
      User.findById(ctx.senderId).select("blockedUsers").lean(),
      User.find({ _id: { $in: recipientUserIds } })
        .select("_id deleted blockedUsers settings.notificationPreview")
        .lean(),
    ]);

    const senderBlockedSet = new Set<string>(
      (senderDoc?.blockedUsers || []).map((id: any) => id.toString())
    );

    const payloadByUserId = new Map<string, string>();
    const eligibleUserIds: any[] = [];

    for (const recipient of recipients) {
      const payload = buildPushNotificationForRecipient(recipient, senderBlockedSet, ctx);
      if (payload) {
        eligibleUserIds.push(recipient._id);
        payloadByUserId.set(recipient._id.toString(), JSON.stringify(payload));
      }
    }

    if (eligibleUserIds.length === 0) return;

    const subscriptions = await PushSubscription.find({
      userId: { $in: eligibleUserIds },
    });

    const promises = subscriptions.map((sub) => {
      const payloadStr = payloadByUserId.get(sub.userId.toString());
      if (!payloadStr) return Promise.resolve();

      const pushConfig = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth,
        },
      };

      return webpush.sendNotification(pushConfig, payloadStr).catch((err) => {
        console.error(`Failed to send push to endpoint: ${sub.endpoint}`, err.statusCode);
        if (err.statusCode === 410 || err.statusCode === 404) {
          return PushSubscription.deleteOne({ _id: sub._id });
        }
      });
    });

    await Promise.all(promises);
  } catch (error) {
    console.error("Error dispatching secure push notifications:", error);
  }
}

export async function sendPushNotification(
  userIds: any[],
  payload: PushPayload
) {
  if (!publicKey || !privateKey) return;

  try {
    const subscriptions = await PushSubscription.find({ userId: { $in: userIds } });
    const payloadStr = JSON.stringify(payload);

    const promises = subscriptions.map((sub) => {
      const pushConfig = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth,
        },
      };

      return webpush.sendNotification(pushConfig, payloadStr).catch((err) => {
        console.error(`Failed to send push to endpoint: ${sub.endpoint}`, err.statusCode);
        if (err.statusCode === 410 || err.statusCode === 404) {
          return PushSubscription.deleteOne({ _id: sub._id });
        }
      });
    });

    await Promise.all(promises);
  } catch (error) {
    console.error("Error sending push notifications:", error);
  }
}
