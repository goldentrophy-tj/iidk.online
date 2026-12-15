(function () {
  if (!/(^|\.)iidk\.gay$/.test(location.hostname)) return;

  var flag = ['#e40303', '#ff8c00', '#ffed00', '#008026', '#004dff', '#750787'];
  var stops = flag.map(function (c, i) { return c + ' ' + (i * 100 / 6) + '% ' + ((i + 1) * 100 / 6) + '%'; }).join(',');
  var style = document.createElement('style');
  style.textContent =
    '.pride-banner{display:block;width:min(560px,86%);margin:20px auto}' +
    '.pride-banner img{display:block;width:100%;height:auto}' +
    '.text-orange-400{background-image:linear-gradient(90deg,' + flag.join(',') + ');-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}' +
    '.bg-orange-400,.hover\\:bg-orange-500:hover{background-image:linear-gradient(135deg,' + stops + ')!important}' +
    '.bg-orange-400:hover{filter:brightness(1.15)}';
  document.head.appendChild(style);

  var link = document.createElement('a');
  link.className = 'pride-banner';
  link.href = 'https://lgbt.foundation/donate/';
  link.rel = 'noopener';
  var img = document.createElement('img');
  img.src = '/pride.png';
  img.alt = 'Donate to LGBT Foundation';
  link.appendChild(img);
  document.body.insertBefore(link, document.body.firstChild);

  function hslToRgb(h) {
    var f = function (n) {
      var k = (n + h / 30) % 12;
      return Math.round(255 * (0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return { r: f(0), g: f(8), b: f(4) };
  }

  function rainbowParticles() {
    var dom = window.pJSDom && window.pJSDom[0];
    if (!dom) return setTimeout(rainbowParticles, 200);
    var pJS = dom.pJS;
    (function frame(now) {
      var hue = (now / 20) % 360;
      var n = pJS.particles.array.length;
      pJS.particles.array.forEach(function (p, i) {
        p.color.rgb = hslToRgb((hue + i * 360 / n) % 360);
      });
      pJS.particles.line_linked.color_rgb_line = hslToRgb(hue);
      requestAnimationFrame(frame);
    })(0);
  }

  if (document.readyState === 'complete') rainbowParticles();
  else window.addEventListener('load', rainbowParticles);
})();
