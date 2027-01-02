/** 在首帧前套用用户手动选过的深浅色；没选过时不设 data-theme，跟随系统。 */
try {
  var yadoTheme = localStorage.getItem('yado.theme');
  if (yadoTheme === 'light' || yadoTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', yadoTheme);
  }
} catch (error) {
  // 存储不可用时跟随系统
}
