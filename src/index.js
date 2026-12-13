'use strict';

// Permissions the "authenticated" role needs for custom routes. Granted on
// startup so a deploy doesn't also require a trip to the admin panel.
const AUTHENTICATED_PERMISSIONS = ['api::goat.goat.reorder'];

module.exports = {
  /**
   * An asynchronous register function that runs before
   * your application is initialized.
   *
   * This gives you an opportunity to extend code.
   */
  register(/*{ strapi }*/) {},

  /**
   * An asynchronous bootstrap function that runs before
   * your application gets started.
   *
   * This gives you an opportunity to set up your data model,
   * run jobs, or perform some special logic.
   */
  async bootstrap({ strapi }) {
    await ensureRolePermissions(strapi, 'authenticated', AUTHENTICATED_PERMISSIONS);
  },
};

async function ensureRolePermissions(strapi, roleType, actions) {
  try {
    const role = await strapi.db
      .query('plugin::users-permissions.role')
      .findOne({ where: { type: roleType }, select: ['id'] });

    if (!role) {
      strapi.log.warn(`Role "${roleType}" not found; skipping permission setup`);
      return;
    }

    for (const action of actions) {
      const existing = await strapi.db
        .query('plugin::users-permissions.permission')
        .findOne({ where: { action, role: { id: role.id } }, select: ['id'] });

      if (!existing) {
        await strapi.db
          .query('plugin::users-permissions.permission')
          .create({ data: { action, role: role.id } });
        strapi.log.info(`Granted ${action} to the ${roleType} role`);
      }
    }
  } catch (error) {
    strapi.log.error('Failed to set up role permissions', error);
  }
}
