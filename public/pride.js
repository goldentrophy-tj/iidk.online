(function () {
  if (!/(^|\.)iidk\.gay$/.test(location.hostname)) return;

  var flag = ['#e40303', '#ff8c00', '#ffed00', '#008026', '#004dff', '#750787'];
  var bright = ['#ff2b2b', '#ff9a1f', '#fff23a', '#2bd95a', '#3d8bff', '#b44dff'];
  var hard = function (colors, angle) {
    return 'linear-gradient(' + angle + ',' + colors.map(function (c, i) {
      return c + ' ' + (i * 100 / colors.length) + '% ' + ((i + 1) * 100 / colors.length) + '%';
    }).join(',') + ')';
  };
  var style = document.createElement('style');
  style.textContent =
    '.pride-banner{display:block;width:min(560px,86%);margin:56px auto 20px}' +
    '.pride-banner img{display:block;width:100%;height:auto}' +
    '.text-orange-400{background-image:' + hard(bright, '90deg') + ';-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;filter:drop-shadow(0 0 2px #000) drop-shadow(0 0 4px #000)}' +
    '.bg-orange-400,.hover\\:bg-orange-500:hover{background-image:' + hard(flag, '135deg') + '!important}' +
    '.bg-orange-400{text-shadow:0 0 3px #000,0 0 6px #000,0 0 10px #000}' +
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

  function rgb(hex) {
    var n = parseInt(hex.slice(1), 16);
    return { r: n >> 16, g: (n >> 8) & 255, b: n & 255 };
  }
  var palette = bright.map(rgb);

  // A dot's color is the flag color for how many other dots are linked to it
  function rainbowParticles() {
    var dom = window.pJSDom && window.pJSDom[0];
    if (!dom) return setTimeout(rainbowParticles, 200);
    var pJS = dom.pJS;
    var link = pJS.particles.line_linked;

    pJS.fn.interact.linkParticles = function (p1, p2) {
      var dx = p1.x - p2.x, dy = p1.y - p2.y;
      var dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > link.distance) return;
      var opacity = link.opacity - dist / (1 / link.opacity) / link.distance;
      if (opacity <= 0) return;
      var c = p1.prideColor || palette[0];
      var ctx = pJS.canvas.ctx;
      ctx.strokeStyle = 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + opacity + ')';
      ctx.lineWidth = link.width;
      ctx.beginPath();
      ctx.moveTo(p1.x, p1.y);
      ctx.lineTo(p2.x, p2.y);
      ctx.stroke();
      ctx.closePath();
    };

    (function frame() {
      var arr = pJS.particles.array;
      for (var i = 0; i < arr.length; i++) {
        var count = 0;
        for (var j = 0; j < arr.length; j++) {
          if (i === j) continue;
          var dx = arr[i].x - arr[j].x, dy = arr[i].y - arr[j].y;
          if (dx * dx + dy * dy <= link.distance * link.distance) count++;
        }
        arr[i].prideColor = palette[Math.min(count, palette.length - 1)];
        arr[i].color.rgb = arr[i].prideColor;
      }
      requestAnimationFrame(frame);
    })();
  }

  if (document.readyState === 'complete') rainbowParticles();
  else window.addEventListener('load', rainbowParticles);
})();
