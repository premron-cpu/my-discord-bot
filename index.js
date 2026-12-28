require("dotenv").config();

const {
  Client,
  GatewayIntentBits,
  PermissionsBitField,
  EmbedBuilder,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ChannelType
} = require("discord.js");

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const GUILD_ID = process.env.GUILD_ID;

// Existing server configuration supplied by you.
const UNVERIFIED_ROLE_ID = "1571720080977436767";
const VERIFIED_ROLE_ID = "1571720073415106570";
const VERIFICATION_CHANNEL_ID = "1571720098828517376";
const APPLICATION_REVIEW_CHANNEL_ID = "1587100850088710274";

if (!TOKEN || !CLIENT_ID || !GUILD_ID) {
  console.error("Missing DISCORD_TOKEN, CLIENT_ID, or GUILD_ID in environment variables.");
  process.exit(1);
}

// Consistent visual theme for the clan verification and application panels.
const THEME = {
  primary: 0x5865F2,
  success: 0x2ECC71,
  danger: 0xE74C3C,
  warning: 0xF1C40F,
  dark: 0x23243A
};
const BRAND_NAME = "JJS • CLAN ACCESS";

function themedEmbed(title, description, color = THEME.primary) {
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(title)
    .setDescription(description)
    .setFooter({ text: BRAND_NAME })
    .setTimestamp();
}

const DATA_DIR = path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "data.json");
fs.mkdirSync(DATA_DIR, { recursive: true });

function loadData() {
  const empty = { enemies: {}, profiles: {}, questions: {}, pendingVerifications: {}, applications: {} };
  if (!fs.existsSync(DATA_FILE)) return empty;
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    // Migrate the old links object into profiles without losing existing account links.
    const oldLinks = data.links || {};
    const profiles = data.profiles || {};
    for (const [guildId, members] of Object.entries(oldLinks)) {
      profiles[guildId] ||= {};
      for (const [memberId, link] of Object.entries(members || {})) {
        if (!profiles[guildId][memberId]) profiles[guildId][memberId] = {
          robloxId: String(link.robloxId),
          username: link.username,
          displayName: link.displayName || link.username,
          verifiedAt: link.linkedAt || null,
          legacyLink: true
        };
      }
    }
    return {
      enemies: data.enemies || {},
      profiles,
      questions: data.questions || {},
      pendingVerifications: data.pendingVerifications || {},
      applications: data.applications || {}
    };
  } catch (error) {
    console.error("Could not read data.json; starting with an empty database:", error);
    return empty;
  }
}

let db = loadData();
function saveData() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));
}
function ensureGuild(guildId) {
  db.enemies[guildId] ||= {};
  db.profiles[guildId] ||= {};
  db.questions[guildId] ||= [];
  db.pendingVerifications[guildId] ||= {};
  db.applications[guildId] ||= {};
}
function isStaff(interaction) {
  return Boolean(interaction.memberPermissions?.has(PermissionsBitField.Flags.ManageGuild));
}
function cleanText(value, max = 1000) {
  return String(value || "").trim().slice(0, max);
}
function applicationKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

async function robloxUserId(username) {
  const response = await fetch("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
  });
  if (!response.ok) throw new Error(`Roblox username lookup failed (${response.status})`);
  const data = await response.json();
  if (!data.data?.length) return null;
  return {
    id: String(data.data[0].id),
    name: data.data[0].name,
    displayName: data.data[0].displayName
  };
}

async function robloxUserById(id) {
  const response = await fetch(`https://users.roblox.com/v1/users/${encodeURIComponent(id)}`);
  if (!response.ok) return null;
  return response.json();
}

async function getFriends(userId) {
  const response = await fetch(`https://friends.roblox.com/v1/users/${encodeURIComponent(userId)}/friends`);
  if (!response.ok) throw new Error(`Roblox friends lookup failed (${response.status})`);
  const data = await response.json();
  return data.data || [];
}

async function getAvatarUrl(userId) {
  try {
    const response = await fetch(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${encodeURIComponent(userId)}&size=150x150&format=Png&isCircular=false`);
    if (!response.ok) return null;
    const data = await response.json();
    return data.data?.[0]?.imageUrl || null;
  } catch {
    return null;
  }
}

const commands = [
  new SlashCommandBuilder()
    .setName("setupverification")
    .setDescription("Post the Roblox verification button in the verification channel."),
  new SlashCommandBuilder()
    .setName("question")
    .setDescription("Manage clan application questions.")
    .addSubcommand(sub => sub.setName("add").setDescription("Add an application question.")
      .addStringOption(option => option.setName("question").setDescription("The question members must answer.").setRequired(true).setMaxLength(200)))
    .addSubcommand(sub => sub.setName("remove").setDescription("Remove an application question by its number.")
      .addIntegerOption(option => option.setName("number").setDescription("Question number shown by /question list.").setRequired(true).setMinValue(1)))
    .addSubcommand(sub => sub.setName("list").setDescription("Show all application questions.")),
  new SlashCommandBuilder()
    .setName("enemy")
    .setDescription("Manage the Roblox enemy list.")
    .addSubcommand(sub => sub.setName("add").setDescription("Add a Roblox user to the enemy list.")
      .addStringOption(option => option.setName("username").setDescription("Roblox username").setRequired(true)))
    .addSubcommand(sub => sub.setName("remove").setDescription("Remove a Roblox user from the enemy list.")
      .addStringOption(option => option.setName("username").setDescription("Roblox username").setRequired(true)))
    .addSubcommand(sub => sub.setName("list").setDescription("Show the enemy list.")),
  new SlashCommandBuilder()
    .setName("check")
    .setDescription("Check a member's saved Roblox friends against the enemy list.")
    .addUserOption(option => option.setName("member").setDescription("Discord member to check").setRequired(true))
].map(command => command.toJSON());

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body: commands });
  console.log("Slash commands registered.");
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once("ready", () => {
  console.log(`Logged in as ${client.user.tag}`);
});

function verifyPanelRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("verification_begin").setLabel("Verify with Roblox").setStyle(ButtonStyle.Success)
  );
}

function ownershipConfirmRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("verification_confirm_ownership").setLabel("I've added the code — verify me").setStyle(ButtonStyle.Primary)
  );
}

function applicationStartRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("application_begin").setLabel("Start clan application").setStyle(ButtonStyle.Success)
  );
}

function questionAnswerRow() {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("application_answer_next").setLabel("Answer question").setStyle(ButtonStyle.Primary)
  );
}

async function sendApplicationForReview(guild, applicantId, application) {
  const reviewChannel = await guild.channels.fetch(APPLICATION_REVIEW_CHANNEL_ID);
  if (!reviewChannel || reviewChannel.type !== ChannelType.GuildText) {
    throw new Error("Application review channel was not found or is not a text channel.");
  }

  const profile = db.profiles[guild.id][applicantId];
  // Discord embeds allow at most 25 fields. Split long applications across
  // several review messages so admins can add as many questions as needed.
  const answerChunks = [];
  for (let index = 0; index < application.answers.length; index += 4) {
    answerChunks.push(application.answers.slice(index, index + 4));
  }
  if (!answerChunks.length) answerChunks.push([]);

  const embeds = answerChunks.map((chunk, chunkIndex) => {
    const embed = themedEmbed(
      chunkIndex === 0 ? "📨 NEW CLAN APPLICATION" : `📄 APPLICATION ANSWERS • PART ${chunkIndex + 1}`,
      chunkIndex === 0
        ? `A new applicant has completed the clan entry form.\n\n**Discord member**\n<@${applicantId}>\n\n**Roblox profile**\n[${profile.username}](https://www.roblox.com/users/${profile.robloxId}/profile)  •  ID: \`${profile.robloxId}\`\n\n**Review status**\n🟡 Awaiting moderator decision`
        : `Additional answers from <@${applicantId}>.`,
      THEME.primary
    );
    for (const item of chunk) {
      const answer = item.answer.length > 1000 ? `${item.answer.slice(0, 997)}...` : item.answer;
      embed.addFields({ name: item.question.slice(0, 256), value: answer || "(No answer)", inline: false });
    }
    return embed;
  });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`application_accept:${applicantId}`).setLabel("✓ Accept applicant").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`application_reject:${applicantId}`).setLabel("✕ Reject applicant").setStyle(ButtonStyle.Danger)
  );
  const message = await reviewChannel.send({ content: `📥 **APPLICATION REVIEW**  •  <@${applicantId}>`, embeds: [embeds[0]], components: [row] });
  for (const embed of embeds.slice(1)) {
    await reviewChannel.send({ content: `↳ **CONTINUED APPLICATION**  •  <@${applicantId}>`, embeds: [embed] });
  }
  application.reviewMessageId = message.id;
  application.status = "pending_review";
  application.submittedAt = new Date().toISOString();
  saveData();
}

client.on("interactionCreate", async interaction => {
  try {
    if (!interaction.guildId) return;
    ensureGuild(interaction.guildId);

    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === "setupverification") {
        if (!isStaff(interaction)) return interaction.reply({ content: "❌ You need the **Manage Server** permission.", ephemeral: true });
        const channel = await interaction.guild.channels.fetch(VERIFICATION_CHANNEL_ID);
        if (!channel || channel.type !== ChannelType.GuildText) {
          return interaction.reply({ content: "❌ The configured verification channel was not found or is not a text channel.", ephemeral: true });
        }
        const panel = themedEmbed(
          "✦ CLAN VERIFICATION",
          [
            "Welcome! Before entering the clan, complete the two-stage access process below.",
            "",
            "**01 — ROBLOX OWNERSHIP**",
            "Link your Roblox profile by proving you own the account. Your profile will be saved for clan security checks.",
            "",
            "**02 — CLAN APPLICATION**",
            "Answer the application questions so the moderators can get to know you.",
            "",
            "**ROLE ACCESS**",
            "Your **Verified** role is assigned only after a moderator accepts your application. Until then, keep your **Unverified** role."
          ].join("\n"),
          THEME.primary
        ).addFields(
          { name: "🔐 Account security", value: "Never share your Roblox password or cookies. Verification uses a temporary code on your Roblox profile.", inline: false },
          { name: "📌 Need help?", value: "If you run into an issue, contact a moderator.", inline: false }
        );
        await channel.send({ embeds: [panel], components: [verifyPanelRow()] });
        return interaction.reply({ content: `✅ Verification panel posted in <#${VERIFICATION_CHANNEL_ID}>.`, ephemeral: true });
      }

      if (interaction.commandName === "question") {
        if (!isStaff(interaction)) return interaction.reply({ content: "❌ You need the **Manage Server** permission.", ephemeral: true });
        const subcommand = interaction.options.getSubcommand();
        const questions = db.questions[interaction.guildId];
        if (subcommand === "add") {
          const question = cleanText(interaction.options.getString("question", true), 200);
          if (!question) return interaction.reply({ content: "❌ The question cannot be empty.", ephemeral: true });
          questions.push(question);
          saveData();
          const embed = themedEmbed("✦ QUESTION ADDED", `**Question ${questions.length}**\n${question}`, THEME.success)
            .setFooter({ text: `${BRAND_NAME} • Questions can be added or removed anytime` });
          return interaction.reply({ embeds: [embed], ephemeral: true });
        }
        if (subcommand === "remove") {
          const number = interaction.options.getInteger("number", true);
          if (number > questions.length) return interaction.reply({ content: `❌ There is no question number ${number}.`, ephemeral: true });
          const [removed] = questions.splice(number - 1, 1);
          saveData();
          return interaction.reply({ embeds: [themedEmbed("✦ QUESTION REMOVED", `**Question ${number}** has been removed.\n\n~~${removed}~~`, THEME.warning)], ephemeral: true });
        }
        if (subcommand === "list") {
          if (!questions.length) return interaction.reply({ content: "There are no application questions yet. Add one with `/question add`.", ephemeral: true });
          const list = questions.map((question, index) => `**${String(index + 1).padStart(2, "0")}**  ${question}`).join("\n\n");
          const embed = themedEmbed("✦ CLAN APPLICATION QUESTIONS", list, THEME.primary)
            .setFooter({ text: `${BRAND_NAME} • ${questions.length} question(s) configured` });
          return interaction.reply({ embeds: [embed], ephemeral: true });
        }
      }

      if (interaction.commandName === "enemy") {
        const subcommand = interaction.options.getSubcommand();
        const username = interaction.options.getString("username");
        if (["add", "remove"].includes(subcommand) && !isStaff(interaction)) {
          return interaction.reply({ content: "❌ You need the **Manage Server** permission to use this command.", ephemeral: true });
        }
        if (subcommand === "list") {
          const enemies = Object.values(db.enemies[interaction.guildId]);
          if (!enemies.length) return interaction.reply({ content: "🚫 The enemy list is empty." });
          const lines = enemies.map((enemy, index) => `${index + 1}. **${enemy.username}**${enemy.displayName && enemy.displayName !== enemy.username ? ` (${enemy.displayName})` : ""}`);
          return interaction.reply({ content: `🚫 **Enemy List**\n\n${lines.join("\n")}`.slice(0, 1900) });
        }
        if (subcommand === "add") {
          await interaction.deferReply({ ephemeral: false });
          const user = await robloxUserId(username);
          if (!user) return interaction.editReply(`❌ I couldn't find the Roblox user **${username}**.`);
          db.enemies[interaction.guildId][user.id] = { username: user.name, displayName: user.displayName, addedBy: interaction.user.id, addedAt: new Date().toISOString() };
          saveData();
          return interaction.editReply(`🚫 Added **${user.name}** (ID: \`${user.id}\`) to the enemy list.`);
        }
        if (subcommand === "remove") {
          await interaction.deferReply({ ephemeral: false });
          const user = await robloxUserId(username);
          if (!user) return interaction.editReply(`❌ I couldn't find the Roblox user **${username}**.`);
          if (!db.enemies[interaction.guildId][user.id]) return interaction.editReply(`ℹ️ **${user.name}** isn't on the enemy list.`);
          delete db.enemies[interaction.guildId][user.id];
          saveData();
          return interaction.editReply(`✅ Removed **${user.name}** from the enemy list.`);
        }
      }

      if (interaction.commandName === "check") {
        await interaction.deferReply({ ephemeral: false });
        const member = interaction.options.getMember("member");
        const profile = db.profiles[interaction.guildId][member.id];
        if (!profile) return interaction.editReply(`❌ ${member} has no Roblox account saved. They must complete Roblox verification first.`);
        const robloxUser = await robloxUserById(profile.robloxId);
        if (!robloxUser) return interaction.editReply("❌ The saved Roblox account could not be found.");
        const friends = await getFriends(profile.robloxId);
        const enemyMap = db.enemies[interaction.guildId];
        const matches = friends.filter(friend => enemyMap[String(friend.id)]);
        const embed = themedEmbed(
          matches.length ? "🚨 ENEMY CONNECTION DETECTED" : "🛡️ NO ENEMY CONNECTION FOUND",
          matches.length
            ? `${member} (**${robloxUser.name}**) is connected to **${matches.length}** account(s) on the clan enemy list.`
            : `${member} (**${robloxUser.name}**) has no detected friends on the current enemy list.`,
          matches.length ? THEME.danger : THEME.success
        )
          .addFields(
            { name: "👤 Discord member", value: `${member}`, inline: true },
            { name: "🎮 Roblox account", value: `[${robloxUser.name}](https://www.roblox.com/users/${robloxUser.id}/profile)`, inline: true },
            { name: "🔎 Friends checked", value: `${friends.length}`, inline: true }
          );
        if (matches.length) {
          const avatar = await getAvatarUrl(matches[0].id);
          if (avatar) embed.setThumbnail(avatar);
          const matchList = matches.slice(0, 20).map((friend, index) => {
            const enemy = enemyMap[String(friend.id)];
            return `${index + 1}. 🔴 **[${enemy.username}](https://www.roblox.com/users/${friend.id}/profile)**${enemy.displayName && enemy.displayName !== enemy.username ? ` (${enemy.displayName})` : ""}\n   Roblox ID: \`${friend.id}\``;
          }).join("\n\n");
          embed.addFields({ name: `🚫 Exact Enemy Matches (${matches.length})`, value: matchList.slice(0, 1024) });
        }
        if (friends.length >= 200) embed.addFields({ name: "Note", value: "Roblox returned a large friend list. The bot checked the full list returned by the endpoint." });
        return interaction.editReply({ embeds: [embed] });
      }
    }

    if (interaction.isButton()) {
      if (interaction.customId === "verification_begin") {
        const modal = new ModalBuilder().setCustomId("verification_username_modal").setTitle("Verify Roblox Account");
        const username = new TextInputBuilder().setCustomId("roblox_username").setLabel("Your Roblox username").setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(50);
        modal.addComponents(new ActionRowBuilder().addComponents(username));
        return interaction.showModal(modal);
      }

      if (interaction.customId === "verification_confirm_ownership") {
        await interaction.deferReply({ ephemeral: true });
        const pending = db.pendingVerifications[interaction.guildId][interaction.user.id];
        if (!pending) return interaction.editReply("❌ No pending Roblox verification was found. Tap Verify again to restart.");
        const currentUser = await robloxUserById(pending.robloxId);
        if (!currentUser) return interaction.editReply("❌ I couldn't retrieve that Roblox profile. Please try again later.");
        if (!String(currentUser.description || "").includes(pending.code)) {
          return interaction.editReply("❌ I couldn't find your verification code in your Roblox profile's About/Description. Add the exact code, save your profile, then tap the button again.");
        }

        db.profiles[interaction.guildId][interaction.user.id] = {
          robloxId: pending.robloxId,
          username: currentUser.name,
          displayName: currentUser.displayName || currentUser.name,
          verifiedAt: new Date().toISOString()
        };
        delete db.pendingVerifications[interaction.guildId][interaction.user.id];
        saveData();

        const questions = db.questions[interaction.guildId];
        if (!questions.length) {
          return interaction.editReply("✅ Roblox ownership verified and your profile has been saved. The clan application questions have not been configured yet. Please contact a moderator.");
        }
        const verifiedEmbed = themedEmbed(
          "✅ ROBLOX ACCOUNT VERIFIED",
          `Your Roblox account **${currentUser.name}** has been successfully verified and saved.\n\nYour next step is the clan application. Your server role will only change after moderator approval.`,
          THEME.success
        ).addFields({ name: "🎮 Saved profile", value: `[View ${currentUser.name}'s Roblox profile](https://www.roblox.com/users/${currentUser.id}/profile)`, inline: false });
        return interaction.editReply({ embeds: [verifiedEmbed], components: [applicationStartRow()] });
      }

      if (interaction.customId === "application_begin") {
        if (!db.profiles[interaction.guildId][interaction.user.id]) {
          return interaction.reply({ content: "❌ Verify your Roblox account first.", ephemeral: true });
        }
        const questions = db.questions[interaction.guildId];
        if (!questions.length) return interaction.reply({ content: "❌ No application questions have been configured yet.", ephemeral: true });
        const existing = db.applications[interaction.guildId][interaction.user.id];
        if (existing?.status === "pending_review") return interaction.reply({ content: "Your application is already waiting for moderator review.", ephemeral: true });
        db.applications[interaction.guildId][interaction.user.id] = {
          status: "in_progress",
          questionIndex: 0,
          questionSet: questions.slice(),
          answers: [],
          startedAt: new Date().toISOString()
        };
        saveData();
        const firstQuestion = themedEmbed(
          `📝 APPLICATION • QUESTION 01/${String(questions.length).padStart(2, "0")}`,
          questions[0],
          THEME.primary
        ).setFooter({ text: `${BRAND_NAME} • Your answers are sent privately` });
        return interaction.reply({ embeds: [firstQuestion], components: [questionAnswerRow()], ephemeral: true });
      }

      if (interaction.customId === "application_answer_next") {
        const application = db.applications[interaction.guildId][interaction.user.id];
        const questions = application?.questionSet || [];
        if (!application || application.status !== "in_progress") return interaction.reply({ content: "❌ You don't have an application in progress. Start again from the verification message.", ephemeral: true });
        const question = questions[application.questionIndex];
        if (!question) return interaction.reply({ content: "❌ These questions have changed. Please restart your application.", ephemeral: true });
        const modal = new ModalBuilder().setCustomId("application_answer_modal").setTitle(`Application Q${application.questionIndex + 1}`);
        const answer = new TextInputBuilder().setCustomId("answer").setLabel(question.slice(0, 45)).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000);
        modal.addComponents(new ActionRowBuilder().addComponents(answer));
        return interaction.showModal(modal);
      }

      if (interaction.customId.startsWith("application_accept:") || interaction.customId.startsWith("application_reject:")) {
        if (!isStaff(interaction)) return interaction.reply({ content: "❌ Only moderators with **Manage Server** permission can review applications.", ephemeral: true });
        const [action, applicantId] = interaction.customId.split(":");
        const application = db.applications[interaction.guildId][applicantId];
        if (!application || application.status !== "pending_review") return interaction.reply({ content: "This application has already been handled or is no longer pending.", ephemeral: true });

        if (action === "application_accept") {
          const member = await interaction.guild.members.fetch(applicantId).catch(() => null);
          if (!member) return interaction.reply({ content: "❌ That applicant is no longer in the server.", ephemeral: true });
          const unverifiedRole = await interaction.guild.roles.fetch(UNVERIFIED_ROLE_ID).catch(() => null);
          const verifiedRole = await interaction.guild.roles.fetch(VERIFIED_ROLE_ID).catch(() => null);
          if (!unverifiedRole || !verifiedRole) return interaction.reply({ content: "❌ I couldn't find one or both configured roles. Check the role IDs.", ephemeral: true });
          await member.roles.add(verifiedRole, `Application accepted by ${interaction.user.tag}`);
          if (member.roles.cache.has(unverifiedRole.id)) await member.roles.remove(unverifiedRole, `Application accepted by ${interaction.user.tag}`);
          application.status = "accepted";
          application.reviewedBy = interaction.user.id;
          application.reviewedAt = new Date().toISOString();
          saveData();
          await interaction.update({ content: `✅ Application accepted by ${interaction.user}. <@${applicantId}> has been given the Verified role.`, embeds: interaction.message.embeds, components: [] });
          const user = await client.users.fetch(applicantId).catch(() => null);
          if (user) await user.send("🎉 Your clan application has been accepted! You now have the Verified role.").catch(() => {});
          return;
        }

        application.status = "rejected";
        application.reviewedBy = interaction.user.id;
        application.reviewedAt = new Date().toISOString();
        saveData();
        await interaction.update({ content: `❌ Application rejected by ${interaction.user}.`, embeds: interaction.message.embeds, components: [] });
        const user = await client.users.fetch(applicantId).catch(() => null);
        if (user) await user.send("Your clan application was not accepted. You can contact a moderator if you have questions.").catch(() => {});
        return;
      }
    }

    if (interaction.isModalSubmit()) {
      if (interaction.customId === "verification_username_modal") {
        await interaction.deferReply({ ephemeral: true });
        const username = cleanText(interaction.fields.getTextInputValue("roblox_username"), 50);
        const user = await robloxUserId(username);
        if (!user) return interaction.editReply(`❌ I couldn't find a Roblox account named **${username}**.`);
        const code = `JJS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
        db.pendingVerifications[interaction.guildId][interaction.user.id] = {
          robloxId: user.id,
          username: user.name,
          code,
          createdAt: new Date().toISOString()
        };
        saveData();
        const ownershipEmbed = themedEmbed(
          "🔐 PROVE ROBLOX ACCOUNT OWNERSHIP",
          `Roblox account found: **[${user.name}](https://www.roblox.com/users/${user.id}/profile)**\n\nTo confirm that this account belongs to you, complete these steps:`,
          THEME.warning
        ).addFields(
          { name: "STEP 01 • OPEN PROFILE", value: `[Open your Roblox profile](https://www.roblox.com/users/${user.id}/profile)`, inline: false },
          { name: "STEP 02 • ADD YOUR TEMPORARY CODE", value: `Place this exact code in your profile's About/Description and save it:\n\n**\`${code}\`**`, inline: false },
          { name: "STEP 03 • CONFIRM", value: "Come back here and press **I've added the code**. You can remove the code from your profile after verification.", inline: false }
        ).setFooter({ text: `${BRAND_NAME} • Never share your password or account cookies` });
        return interaction.editReply({ embeds: [ownershipEmbed], components: [ownershipConfirmRow()] });
      }

      if (interaction.customId === "application_answer_modal") {
        const application = db.applications[interaction.guildId][interaction.user.id];
        const questions = application?.questionSet || [];
        if (!application || application.status !== "in_progress") return interaction.reply({ content: "❌ Your application session was not found. Please start again.", ephemeral: true });
        const question = questions[application.questionIndex];
        if (!question) return interaction.reply({ content: "❌ The question list changed. Please restart your application.", ephemeral: true });
        const answer = cleanText(interaction.fields.getTextInputValue("answer"), 1000);
        application.answers.push({ question, answer });
        application.questionIndex++;
        saveData();

        if (application.questionIndex < questions.length) {
          const nextQuestion = themedEmbed(
            `📝 APPLICATION • QUESTION ${String(application.questionIndex + 1).padStart(2, "0")}/${String(questions.length).padStart(2, "0")}`,
            `✓ Previous answer saved.\n\n${questions[application.questionIndex]}`,
            THEME.primary
          ).setFooter({ text: `${BRAND_NAME} • Keep going, you're making progress` });
          return interaction.reply({ embeds: [nextQuestion], components: [questionAnswerRow()], ephemeral: true });
        }

        await interaction.deferReply({ ephemeral: true });
        try {
          await sendApplicationForReview(interaction.guild, interaction.user.id, application);
          const submitted = themedEmbed(
            "📨 APPLICATION SUBMITTED",
            "Your answers have been delivered to the moderators for review.\n\n**What happens next?**\nA moderator will review your application and choose to accept or reject it. Your **Unverified** role will remain until your application is accepted.",
            THEME.success
          );
          return interaction.editReply({ embeds: [submitted] });
        } catch (error) {
          console.error("Application submission failed:", error);
          return interaction.editReply("❌ I couldn't submit your application. Please contact a moderator; your answers are saved, so you don't need to re-enter them.");
        }
      }
    }
  } catch (error) {
    console.error(error);
    const message = "❌ Something went wrong. Please try again later.";
    if (interaction.deferred || interaction.replied) await interaction.editReply(message).catch(() => {});
    else await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
  }
});

(async () => {
  await registerCommands();
  await client.login(TOKEN);
})();
